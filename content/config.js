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

Cu.import("resource://gre/modules/Services.jsm");

Cu.import("chrome://greasemonkey-modules/content/miscApis.js");
Cu.import("chrome://greasemonkey-modules/content/prefManager.js");
Cu.import("chrome://greasemonkey-modules/content/script.js");
Cu.import("chrome://greasemonkey-modules/content/thirdParty/matchPattern.js");
Cu.import("chrome://greasemonkey-modules/content/util.js");


const TAG_USER_SCRIPT_CONFIG = "UserScriptConfig";
// Imported scripts still waiting for their files at startup: fetched this
// long after it, this many scripts at a time (_fetchWaitingDependencies).
const WAITING_DEPENDENCIES_DELAY_MS = 5000;
const WAITING_DEPENDENCIES_AT_ONCE = 4;
// config.xml is written this long after the last change, and at least this
// often while changes keep coming (_scheduleSave).
const SAVE_DELAY_MS = 250;
const SAVE_AT_LEAST_EVERY_MS = 1000;
// Next to config.xml: the entries of scripts an import installed that no
// config.xml in place lists yet (Config.noteImported), one per line.
const IMPORT_JOURNAL_NAME = "import-journal.txt";

function Config() {
  this._saveTimer = null;
  this._scripts = null;
  this._configFile = GM_util.scriptDir();
  this._configFile.append("config.xml");
  this._configWriter = new OrderedFileWriter(this._configFile);
  // Scripts an import installed that no config.xml in place lists yet:
  // their entries wait in the import journal meanwhile (noteImported).
  this._journal = [];
  this._journalFile = GM_util.scriptDir();
  this._journalFile.append(IMPORT_JOURNAL_NAME);
  try {
    this._globalExcludes = JSON.parse(GM_prefRoot.getValue("globalExcludes"));
  } catch (e) {
    this._globalExcludes = JSON.parse(GM_prefRoot.getDefaultValue("globalExcludes"));
  }
  this._observers = [];
  // Populated by _scanOrphans() during initialize(); each entry is
  // { basedir, userJsFile, path } describing a <profile>/gm_scripts/
  // subfolder that isn't referenced by any <Script> in config.xml
  // but DOES contain a *.user.js file we could reinstall from.
  this._orphans = [];
}

Config.prototype.GM_GUID = GM_CONSTANTS.addonGUID;

Config.prototype.initialize = function () {
  this._updateVersion();
  let waiting = this._load();
  this._adoptInterruptedImport(waiting);
  this._fetchWaitingDependencies(waiting);
  this._orphans = this._scanOrphans();
  if (this._orphans.length > 0) {
    // Non-ASCII text in code is written as escapes, which read the same
    // whatever charset the file is loaded with: modules, and subscripts
    // loaded without one, are read as Latin-1, so a literal em dash
    // showed as "â" (issue #28).
    let lines = ["Greasemonkey: found "
        + this._orphans.length
        + " orphaned script directory(ies) under <profile>/gm_scripts/"
        + " \u2014 script files exist on disk but no <Script> entry in"
        + " config.xml references them.  Open the User Scripts pane"
        + " in about:addons and click \"Recover Orphans\" to reinstall."];
    for (let i = 0; i < this._orphans.length; i++) {
      lines.push("  - " + this._orphans[i].basedir
          + " -> " + this._orphans[i].path);
    }
    try {
      Services.console.logStringMessage(lines.join("\n"));
    } catch (e) {
      // logStringMessage can't fail in any realistic case, but be
      // defensive — never let console-logging take down startup.
    }
  }
};

/**
 * Returns a read-only snapshot of the orphan list discovered during
 * initialize().  Consumed by the User Scripts pane (Recover Orphans
 * button) and by future tooling that wants to inspect the state
 * without re-walking the filesystem.
 *
 * @returns {Array<{basedir: string, userJsFile: nsIFile, path: string}>}
 */
Config.prototype.getOrphans = function () {
  return this._orphans.concat();
};

/**
 * Re-runs _scanOrphans() and replaces the cached list with the fresh
 * filesystem state.  Returns the new list (same shape as getOrphans).
 *
 * The cached _orphans list is populated once during initialize() and,
 * before this method existed, was never refreshed.  That caused two
 * symptoms after a successful Recover-Orphans run:
 *   (a) The "Recover N orphans..." link kept reappearing in
 *       about:addons → User Scripts whenever the pane re-rendered,
 *       even though the orphan dirs had been renamed to .recovered
 *       (which the scanner skips).
 *   (b) Clicking that stale link tried to read .user.js from the
 *       original (now non-existent) paths and produced a flood of
 *       NS_ERROR_FILE_NOT_FOUND errors in the summary alert.
 *
 * The User Scripts pane's init() now calls this before reading the
 * list, and GM_recoverOrphans() calls it after a recovery pass to
 * keep the in-memory state honest.
 */
Config.prototype.refreshOrphans = function () {
  this._orphans = this._scanOrphans();
  return this._orphans.concat();
};

/**
 * Scans <profile>/gm_scripts/ for subdirectories that aren't claimed
 * by any <Script> entry in config.xml.  An orphan is a directory
 * that:
 *   - is NOT named the same as any installed script's basedir, AND
 *   - contains at least one *.user.js file
 *
 * The .user.js path is captured so the UI can call directly into
 * the existing install pipeline (parseScript + installScriptFromSource)
 * without re-walking the directory.
 *
 * Returns an empty array if gm_scripts/ doesn't exist or contains no
 * orphans.  Defensive against directoryEntries throwing on weird
 * permission / filesystem states (the catch logs but keeps going).
 *
 * @returns {Array<{basedir: string, userJsFile: nsIFile, path: string}>}
 */
Config.prototype._scanOrphans = function () {
  let scriptDir = GM_util.scriptDir();
  if (!scriptDir || !scriptDir.exists() || !scriptDir.isDirectory()) {
    return [];
  }

  // Build the set of basedirs the loaded scripts already claim.
  // O(n) once per startup; lookup is O(1) via Set.has.
  let knownBasedirs = new Set();
  for (let i = 0; i < this._scripts.length; i++) {
    let s = this._scripts[i];
    if (s._basedir) {
      knownBasedirs.add(s._basedir);
    }
  }

  let orphans = [];
  let entries;
  try {
    entries = scriptDir.directoryEntries;
  } catch (e) {
    GM_util.logError(
        "Greasemonkey orphan scan: enumerating gm_scripts/ failed: " + e,
        true, e.fileName, e.lineNumber);
    return [];
  }

  while (entries.hasMoreElements()) {
    let entry;
    try {
      entry = entries.getNext().QueryInterface(Ci.nsIFile);
    } catch (e) {
      continue;
    }
    // Skip files at the gm_scripts/ root (config.xml, per-script
    // *.db storage files).  Orphans are always directories.
    if (!entry.isDirectory()) {
      continue;
    }
    let leafName = entry.leafName;
    if (knownBasedirs.has(leafName)) {
      continue;
    }
    // Skip post-recovery backup directories left behind by
    // GM_recoverOrphans().  Without this guard, a successful
    // recovery would immediately re-flag its own .recovered
    // backups on the next startup, and the "Recover N orphans..."
    // link would never go away.  The .recovered suffix is owned
    // exclusively by the recovery flow (see addonsOverlay.js),
    // so matching on it is unambiguous.
    if (/\.recovered$/i.test(leafName)) {
      continue;
    }

    // Look for a *.user.js file directly inside this orphan dir.
    // (We don't recurse — the GM layout puts the user.js at the
    // top of the per-script dir.)
    let userJsFile = null;
    try {
      let subEntries = entry.directoryEntries;
      while (subEntries.hasMoreElements()) {
        let f = subEntries.getNext().QueryInterface(Ci.nsIFile);
        if (f.isFile() && /\.user\.js$/i.test(f.leafName)) {
          userJsFile = f;
          break;
        }
      }
    } catch (e) {
      continue;
    }

    if (userJsFile) {
      orphans.push({
        "basedir": leafName,
        "userJsFile": userJsFile,
        "path": userJsFile.path,
      });
    }
  }

  // By folder name, numbers as numbers (many2 before many10): the
  // directory listing gave them as text.
  orphans.sort(function (aA, aB) {
    return naturalCompare(aA.basedir, aB.basedir);
  });
  return orphans;
};

/**
 * Compares two names the way people read them: runs of digits as numbers
 * ("many2" before "many10"), the rest without regard to case.
 *
 * @param {string} aA
 * @param {string} aB
 * @returns {number} Below, at or above 0.
 */
function naturalCompare(aA, aB) {
  let partsA = String(aA).toLowerCase().match(/\d+|\D+/g) || [];
  let partsB = String(aB).toLowerCase().match(/\d+|\D+/g) || [];
  for (let i = 0; i < Math.min(partsA.length, partsB.length); i++) {
    let a = partsA[i];
    let b = partsB[i];
    if (a == b) {
      continue;
    }
    if (/^\d/.test(a) && /^\d/.test(b)) {
      // Numbers by value; equal values (7 and 007) by their digits.
      let diff = Number(a) - Number(b);
      return diff || ((a < b) ? -1 : 1);
    }
    return (a < b) ? -1 : 1;
  }
  return partsA.length - partsB.length;
}

Config.prototype.addObserver = function (aObserver, aScript) {
  let observers = aScript ? aScript._observers : this._observers;
  observers.push(aObserver);
};

Config.prototype.removeObserver = function (aObserver, aScript) {
  let _message = GM_CONSTANTS.info.scriptHandler + " - "
      + "Config: An observer not found";
  let observers = aScript ? aScript._observers : this._observers;
  let index = observers.indexOf(aObserver);
  if (index == -1) {
    // GM_util.logError(_message);
    dump(_message + "\n");
  } else {
    observers.splice(index, 1);
  }
},

Config.prototype._notifyObservers = function (aScript, aEvent, aData) {
  let observers = this._observers.concat(aScript._observers);
  for (let i = 0, iLen = observers.length; i < iLen; i++) {
    let observer = observers[i];
    observer.notifyEvent(aScript, aEvent, aData);
  }
};

Config.prototype._changed = function (aScript, aEvent, aData, aDontSave) {
  if (!aDontSave) {
    this._save();
  }

  this._notifyObservers(aScript, aEvent, aData);
};

Config.prototype.installIsUpdate = function (aScript) {
  return this._find(aScript) > -1;
};

Config.prototype._find = function (aScript) {
  for (let i = 0, iLen = this._scripts.length; i < iLen; i++) {
    let script = this._scripts[i]; 
    if (script.id == aScript.id) {
      return i;
    }
  }

  return -1;
};

Config.prototype._load = function () {
  let configContents = "<" + TAG_USER_SCRIPT_CONFIG + "/>";
  if (this._configFile.exists()) {
    configContents = GM_util.getContents(this._configFile);
  }
  let nodes = scriptNodes(configContents);

  this._scripts = [];
  let waiting = [];
  for (let i = 0; i < nodes.length; i++) {
    let script;
    try {
      script = new Script(nodes[i]);
    } catch (e) {
      // If parsing the script node failed, fail gracefully by skipping it.
      GM_util.logError(e, false, e.fileName, e.lineNumber);
      continue;
    }
    this._addLoadedScript(script, waiting);
  }
  return waiting;
};

/**
 * Adds a script read from config.xml (or the import journal), after a
 * look at its files.
 *
 * @param {Script}   aScript
 * @param {Script[]} aWaiting - Gets it if it still waits for files an
 *   import was fetching (see _fetchWaitingDependencies).
 */
Config.prototype._addLoadedScript = function (aScript, aWaiting) {
  let _allFilesExist = aScript.allFilesExistResult();
  if (aScript._dependenciesPending && aScript.fileExists(aScript.file)) {
    // Imported, but the browser closed before its files were in: it
    // still waits for them (and runs on no page), and they are fetched
    // again shortly (see initialize).  Whatever is missing: one waiting
    // only for its @icon (not among the files checked above) was
    // otherwise never fetched, and so never ran.
    this._scripts.push(aScript);
    aWaiting.push(aScript);
    return undefined;
  }
  if (_allFilesExist.length == 0) {
    // Files are intact.  If the script was previously flagged
    // broken (a transient file-system glitch or a partial backup
    // restore that's since been completed), clear the flag so the
    // User Scripts panel renders it normally.  Doesn't auto-
    // re-enable — the user must explicitly toggle it back on.
    if (aScript.broken) {
      aScript.clearBroken();
      this._changed(aScript, "modified", null);
    }
    this._scripts.push(aScript);
  } else {
    // Files are missing.  Historically (~3.6.x) the entry was
    // removed from config.xml at this point and the script was
    // permanently forgotten.  That was destructive: a version
    // downgrade that wrote different file paths, or a backup that
    // restored config.xml but not all the script directories,
    // would silently delete the user's entire script collection.
    //
    // The non-destructive replacement:
    //   - Mark the script broken + record which files are missing.
    //   - Disable the script (so it doesn't try to inject with a
    //     broken file set and throw at first @require fetch).
    //   - KEEP the entry in config.xml.  Next startup will retry
    //     allFilesExistResult; if the files came back, clearBroken()
    //     above fires and the script recovers automatically.
    //
    // The user sees the script in the User Scripts panel marked
    // as broken (rendered by addonsOverlay.js / the Recover-
    // Orphans UI, separate commit).
    let _info = GM_CONSTANTS.localeStringBundle.createBundle(
        GM_CONSTANTS.localeGreasemonkeyProperties)
        .GetStringFromName("error.scriptIsNotComplete")
        .replace("%1", aScript.name)
        .replace("%2", _allFilesExist);
    GM_util.logError(_info, false, aScript.fileURL, null);
    aScript.markBroken(_allFilesExist);
    this._scripts.push(aScript);
    // Persist the broken flag so the panel renders correctly on
    // next start without redoing the file-system probe.
    this._changed(aScript, "modified", null);
  }
};

/**
 * Fetches the files of scripts an import installed without them (see
 * Script.markDependenciesPending), a few at a time, shortly after startup
 * so they don't slow it down.
 *
 * @param {Script[]} aScripts
 */
Config.prototype._fetchWaitingDependencies = function (aScripts) {
  if (!aScripts.length) {
    return undefined;
  }
  let queue = aScripts.concat();
  let next = function () {
    let script = queue.shift();
    if (script) {
      script.fetchPendingDependencies(null, next);
    }
  };
  GM_util.timeout(function () {
    for (let i = 0; i < WAITING_DEPENDENCIES_AT_ONCE; i++) {
      next();
    }
  }, WAITING_DEPENDENCIES_DELAY_MS);
};

/**
 * Writes config.xml a moment after a change (SAVE_DELAY_MS), so that a
 * burst of changes is one write, but at least every SAVE_AT_LEAST_EVERY_MS
 * while they keep coming.  Each change used to put the write off again:
 * an import makes one every few milliseconds, so nothing was written
 * until it was over, and a crash meanwhile left every script it had
 * installed out of config.xml (as orphaned folders).
 */
Config.prototype._scheduleSave = function () {
  let now = Date.now();
  if (this._saveTimer) {
    this._saveTimer.cancel();
  } else {
    this._firstUnsaved = now;
  }
  let delay = Math.max(0, Math.min(SAVE_DELAY_MS,
      this._firstUnsaved + SAVE_AT_LEAST_EVERY_MS - now));
  this._saveTimer = Components.classes["@mozilla.org/timer;1"]
      .createInstance(Components.interfaces.nsITimer);
  let config = this;
  this._saveTimer.initWithCallback({
    "notify": function () {
      config._save(true);
    },
  }, delay, Ci.nsITimer.TYPE_ONE_SHOT);
};

/**
 * Writes a change config.xml is still waiting for, at once and before
 * returning: called on quit, when a write put off a moment (or one done on
 * another thread) could be cut short.
 */
Config.prototype.flushSave = function () {
  if (this._saveTimer) {
    this._save(true, true);
  }
};

/**
 * @param {boolean} [aSaveNow] - Write now, not a moment after the last
 *   change (see _scheduleSave).
 * @param {boolean} [aBeforeReturning] - Write on this thread, finished when
 *   this returns (flushSave); otherwise the file is written on another.
 */
Config.prototype._save = function (aSaveNow, aBeforeReturning) {
  // If we have not explicitly been told to save now, then defer execution
  // via a timer, to avoid locking up the UI.
  if (!aSaveNow) {
    this._scheduleSave();
    return undefined;
  }
  if (this._saveTimer) {
    this._saveTimer.cancel();
    this._saveTimer = null;
  }

  let text = this._configText(this._scripts);
  // The import journal's scripts this text lists: once it is in place,
  // the journal lets them go.
  let listed = this._journal.concat();
  let config = this;
  this._configWriter.write(text, !!aBeforeReturning,
      function (aError, aSuperseded) {
        if (!aError && !aSuperseded) {
          config._journalSaved(listed);
        }
      });
};

/**
 * @param {Script[]} aScripts
 * @returns {string} config.xml's text for them.
 */
Config.prototype._configText = function (aScripts) {
  let doc = Components.classes["@mozilla.org/xmlextras/domparser;1"]
      .createInstance(Components.interfaces.nsIDOMParser)
      .parseFromString(
          "<" + TAG_USER_SCRIPT_CONFIG + "></" + TAG_USER_SCRIPT_CONFIG + ">",
          "text/xml");

  for (let i = 0, iLen = aScripts.length; i < iLen; i++) {
    doc.firstChild.appendChild(doc.createTextNode("\n\t"));
    doc.firstChild.appendChild(aScripts[i].toConfigNode(doc));
  }

  doc.firstChild.appendChild(doc.createTextNode("\n"));

  return Components.classes["@mozilla.org/xmlextras/xmlserializer;1"]
      .createInstance(Components.interfaces.nsIDOMSerializer)
      .serializeToString(doc);
};

/**
 * Keeps the config.xml entry of a script an import just installed, with
 * the settings it brought, in the import journal next to config.xml, until
 * a config.xml listing it is in place.  config.xml is written a moment
 * after changes (at least every second while they keep coming, later
 * while the import keeps the browser busy): a crash meanwhile left the
 * scripts as orphaned folders, without their settings.  The next start
 * adds them back from the journal (_adoptInterruptedImport).
 *
 * The entry is added to the journal at once, as a line of its own: a
 * write in the background was still waiting when the browser was killed.
 *
 * @param {Script} aScript - Installed.
 */
Config.prototype.noteImported = function (aScript) {
  if (this._journal.indexOf(aScript) == -1) {
    this._journal.push(aScript);
  }
  appendFileNow(JSON.stringify(this._configText([aScript])) + "\n",
      this._journalFile);
};

/**
 * A config.xml listing aListed is in place: the journal lets them go.
 *
 * @param {Script[]} aListed
 */
Config.prototype._journalSaved = function (aListed) {
  if (!aListed.length) {
    return undefined;
  }
  this._journal = this._journal.filter(function (aScript) {
    return aListed.indexOf(aScript) == -1;
  });
  this._writeJournal();
};

/**
 * Writes the import journal again: the entries of its scripts still
 * installed (at most a second's worth of an import).  With none left, the
 * file goes.
 */
Config.prototype._writeJournal = function () {
  let scripts = this._scripts;
  this._journal = this._journal.filter(function (aScript) {
    return scripts.indexOf(aScript) > -1;
  });
  if (this._journal.length) {
    writeFileNow(this._journal.map(function (aScript) {
      return JSON.stringify(this._configText([aScript])) + "\n";
    }, this).join(""), this._journalFile);
    return undefined;
  }
  try {
    if (this._journalFile.exists()) {
      this._journalFile.remove(false);
    }
  } catch (e) {
    GM_util.logError("Greasemonkey: " + IMPORT_JOURNAL_NAME
        + " couldn't be removed: " + e, false);
  }
};

/**
 * Adds back the scripts an import had installed when the browser closed
 * or crashed before config.xml listed them (see noteImported): each as
 * config.xml would have had it, if its folder is there and no script
 * listed has its folder or id.  One still waiting for its files gets
 * them fetched, as after any interrupted import.
 *
 * @param {Script[]} aWaiting - See _addLoadedScript.
 */
Config.prototype._adoptInterruptedImport = function (aWaiting) {
  if (!this._journalFile.exists()) {
    return undefined;
  }
  let lines = [];
  try {
    lines = GM_util.getContents(this._journalFile).split("\n");
  } catch (e) {
    GM_util.logError(
        "Greasemonkey: " + IMPORT_JOURNAL_NAME + " couldn't be read: " + e,
        false);
  }
  // By folder, in the order they came; a later line (the same script
  // noted again) replaces an earlier one.  A line cut short by the crash
  // is left out.
  let entries = new Map();
  lines.forEach(function (aLine) {
    let node;
    try {
      node = scriptNodes(JSON.parse(aLine))[0];
    } catch (e) {
      return undefined;
    }
    if (node) {
      entries.set(node.getAttribute("basedir"), node);
    }
  });
  let nodes = Array.from(entries.values());
  let basedirs = new Set();
  let ids = new Set();
  this._scripts.forEach(function (aScript) {
    basedirs.add(aScript._basedir);
    ids.add(aScript.id);
  });
  let adopted = [];
  for (let i = 0; i < nodes.length; i++) {
    let script;
    try {
      script = new Script(nodes[i]);
    } catch (e) {
      continue;
    }
    if (!script._basedir || basedirs.has(script._basedir)
        || ids.has(script.id) || !script.fileExists(script.file)) {
      continue;
    }
    basedirs.add(script._basedir);
    ids.add(script.id);
    this._addLoadedScript(script, aWaiting);
    adopted.push(script);
  }
  // In the journal until a config.xml listing them is in place.
  this._journal = adopted;
  if (!adopted.length) {
    this._writeJournal();
    return undefined;
  }
  Services.console.logStringMessage("Greasemonkey: added back "
      + adopted.length + " script(s) an import had installed when the"
      + " browser closed: " + adopted.map(function (aScript) {
        return aScript.name;
      }).join(", "));
  this._save();
};

// Backward compatibility.
// Just aliasing it.
Config.prototype.save = Config.prototype._save;

Config.prototype.install = function (
    aScript, aOldScript, aTempDir /* ignore */) {
  let existingIndex = this._find(aOldScript || aScript);
  if (!aOldScript && (existingIndex > -1)) {
    aOldScript = this.scripts[existingIndex];
  }

  if (aOldScript) {
    // Save the old script's state.
    aScript._enabled = aOldScript.enabled;
    aScript.checkRemoteUpdates = aOldScript.checkRemoteUpdates;
    aScript.userExcludes = aOldScript.userExcludes;
    // A needed fix for script update (if contains userMatches).
    // See #2455.
    // aScript.userMatches = aOldScript.userMatches;
    aScript.userMatches = aOldScript.userMatches.map(function (aMatch) {
      return aMatch.pattern;
    });
    aScript.userIncludes = aOldScript.userIncludes;
    aScript.userOverride = aOldScript.userOverride;
    // The first install outlives updates; _installTime, set below, is this
    // version's.
    aScript._firstInstallTime = aOldScript.firstInstallTime;
    aScript.httpOnlyCookies = aOldScript.httpOnlyCookies;
    // The user's own Run at / No frames / Inject into outrank the new
    // version's metadata, as in Violentmonkey.
    aScript._userRunAt = aOldScript._userRunAt;
    aScript._userNoframes = aOldScript._userNoframes;
    aScript._userInjectInto = aOldScript._userInjectInto;

    // Uninstall the old script.
    this.uninstall(aOldScript, true);
  }

  aScript._dependhash = GM_util.hash(aScript._rawMeta);
  aScript._installTime = new Date().getTime();

  this._scripts.push(aScript);

  if (existingIndex > -1) {
    this.move(aScript, existingIndex - this._scripts.length + 1);
  }

  if (aOldScript) {
    this._changed(aScript, "modified", aOldScript.id);
  } else {
    this._changed(aScript, "install", existingIndex);
  }
};

Config.prototype.uninstall = function (aScript, aForUpdate) {
  if (typeof aForUpdate == "undefined") {
    aForUpdate = false;
  }

  let idx = this._find(aScript);
  if (idx > -1) {
    this._scripts.splice(idx, 1);
    aScript.uninstall(aForUpdate);
  }
};

/**
 * Moves an installed user script to a new position
 * in the array of installed scripts.
 *
 * @param script The script to be moved.
 * @param destination Can be either (a) a numeric offset for the script to be
 *                    moved by, or (b) another installed script to which
 *                    position the script will be moved.
 */
Config.prototype.move = function (aScript, aDestination) {
  let from = this._scripts.indexOf(aScript);
  let to = -1;

  // Make sure the user script is installed.
  if (from == -1) {
    return undefined;
  }

  if (typeof aDestination == "number") {
    // If destination is an offset.
    to = from + aDestination;
    to = Math.max(0, to);
    to = Math.min(this._scripts.length - 1, to);
  } else {
    // If destination is a script object.
    to = this._scripts.indexOf(aDestination);
  }

  if (to == -1) {
    return undefined;
  }

  let tmp = this._scripts.splice(from, 1)[0];
  this._scripts.splice(to, 0, tmp);
  this._changed(aScript, "move", to);
},

Object.defineProperty(Config.prototype, "globalExcludes", {
  "get": function Config_getGlobalExcludes() {
    return this._globalExcludes.concat();
  },
  "set": function Config_setGlobalExcludes(aVal) {
    this._globalExcludes = aVal.concat();
    GM_prefRoot.setValue("globalExcludes", JSON.stringify(this._globalExcludes));
  },
  "configurable": true,
  "enumerable": true,
});

Object.defineProperty(Config.prototype, "scripts", {
  "get": function Config_getScripts() {
    return this._scripts.concat();
  },
  "enumerable": true,
});

Config.prototype.getMatchingScripts = function (aTestFunc) {
  return this._scripts.filter(aTestFunc);
};

/**
 * Applies local edits: re-parses every script whose file changed on disk,
 * whatever its @run-at.  (Called once per phase before, it never saw
 * document-body scripts, so their edits ran with stale metadata.)  A
 * script still waiting for an earlier edit's @require files takes the page
 * into its pendingExec list instead, to run there once they are in.
 *
 * @param {string}     [aUrl]      - The page being loaded, if any.
 * @param {number}     [aWindowId] - Its window, if any.
 * @param {XULBrowser} [aBrowser]  - Its browser, if any.
 */
Config.prototype.updateModifiedScripts = function (
    aUrl, aWindowId, aBrowser) {
  // isModified() records the new file time, so it runs once per script.
  let edited = new Set();
  let scripts = this.getMatchingScripts(function (aScript) {
    if (aScript.isModified()) {
      edited.add(aScript);
      return true;
    }
    return aScript.pendingExec.length != 0;
  });
  if (scripts.length == 0) {
    return undefined;
  }

  for (let i = 0, iLen = scripts.length; i < iLen; i++) {
    let script = scripts[i];
    // A new edit is parsed even while an earlier one's download runs:
    // waiting for it used to leave the fix unread for good if the
    // download failed.
    if (edited.has(script)) {
      let scope = {};
      Cu.import("chrome://greasemonkey-modules/content/parseScript.js", scope);
      let parsedScript = scope.parse(
          script.textContent, GM_util.getUriFromUrl(script.downloadURL));
      // The edited script is reloaded either way; errors and ignored
      // lines (warnings, e.g. an unusable @match) are reported.
      let problems = [];
      if (!parsedScript || parsedScript.parseErrors.length) {
        let bundle = GM_CONSTANTS.localeStringBundle.createBundle(
            GM_CONSTANTS.localeGreasemonkeyProperties);
        problems.push(bundle.GetStringFromName("error.parsingScript")
            + "\n" + (parsedScript
                ? parsedScript.parseErrors
                : bundle.GetStringFromName("error.unknown")));
      }
      if (parsedScript) {
        problems = problems.concat(parsedScript.parseWarnings);
      }
      if (problems.length) {
        // The notification bar collapses line breaks, hence the dashes.
        let message = "(" + script.localized.name + ") "
            + problems.join(" \u2014 ");
        let chromeWin = GM_util.getBrowserWindow();
        if (chromeWin && chromeWin.gBrowser) {
          let buttons = [];
          buttons.push({
            "accessKey": GM_CONSTANTS.localeStringBundle.createBundle(
                GM_CONSTANTS.localeGreasemonkeyProperties)
                .GetStringFromName("notification.ok.accesskey"),
            "callback": function () {},
            "label": GM_CONSTANTS.localeStringBundle.createBundle(
                GM_CONSTANTS.localeGreasemonkeyProperties)
                .GetStringFromName("notification.ok.label"),
            "popup": null,
          });

          let notificationBox = chromeWin.gBrowser.getNotificationBox();
          let notification = notificationBox.appendNotification(
              message,
              "greasemonkey-parse-userscript",
              "chrome://greasemonkey/skin/icon16.png",
              notificationBox.PRIORITY_WARNING_MEDIUM,
              buttons
            );
          notification.persistence = -1;
        }
        GM_util.logError(message, true, script.fileURL, null);
      }
      script.updateFromNewScript(parsedScript, aUrl, aWindowId, aBrowser);
    } else if (aWindowId) {
      // We are already downloading dependencies for this script
      // so add its window to the list.
      script.pendingExec.push({
        "browser": aBrowser,
        "url": aUrl,
        "windowId": aWindowId,
      });
    }
  }

  this._save();
};

Config.prototype.getExistingScriptByScript = function (aScript) {
  let existingIndex = this._find(aScript);
  if (existingIndex > -1) {
    return this.scripts[existingIndex];
  } else {
    return null;
  }
};

Config.prototype.getScriptById = function (aScriptId) {
  for (let i = 0, iLen = this.scripts.length; i < iLen ; i++) {
    let script = this.scripts[i];
    if (aScriptId == script.id) {
      return script;
    }
  }
};

/**
 * Checks whether the version has changed since the last run and performs
 * any necessary upgrades.
 */
Config.prototype._updateVersion = function () {
  Cu.import("resource://gre/modules/AddonManager.jsm");
  AddonManager.getAddonByID(this.GM_GUID, function (aAddon) {
    var oldVersion = GM_prefRoot.getValue("version");
    var newVersion = aAddon.version;

    // Update the stored current version so we don't do this work again.
    GM_prefRoot.setValue("version", newVersion);

    if (oldVersion == GM_CONSTANTS.addonVersionFirst) {
      // This is the first launch.
      // Show the welcome screen.
      /*
      let chromeWin = GM_util.getBrowserWindow();
      if (chromeWin && chromeWin.gBrowser) {
        chromeWin.setTimeout(function () {
          let url = "http://www.greasespot.net/p/welcome.html"
              + "?utm_source=xpi&utm_medium=xpi&utm_campaign=welcome"
              + "&utm_content=" + newVersion;
          // The setTimeout makes sure we do not execute too early
          // - sometimes the window isn't quite ready to add a tab yet.
          chromeWin.gBrowser.selectedTab = chromeWin.gBrowser.addTab(url);
        }, 1000);
      }
      */
    }

    let _versionMajor = "3";
    let _versionMinor = "5";
    if (newVersion.match(
        new RegExp("^" + _versionMajor + "\\." + _versionMinor, ""))
        && (oldVersion != newVersion)) {
      // See #1944.
      // Re-scan config to load new metadata values.
      var scope = {};
      Cu.import("chrome://greasemonkey-modules/content/parseScript.js", scope);
      for (let i = 0, iLen = this._scripts.length; i < iLen; i++) {
        let script = this._scripts[i];
        let parsedScript = scope.parse(
            script.textContent, GM_util.getUriFromUrl(script.downloadURL));
        try {
          script.updateFromNewScript(parsedScript);
        } catch (e) {
          // Ignore.
        }
      }
    }
  }.bind(this));
};

/**
 * @param {string} aText - config.xml's text (or the import journal's).
 * @returns {Element[]} Its <Script> entries, in order.
 */
function scriptNodes(aText) {
  let doc = Components.classes["@mozilla.org/xmlextras/domparser;1"]
      .createInstance(Components.interfaces.nsIDOMParser)
      .parseFromString(aText, "text/xml");
  let snapshot = doc.evaluate("/" + TAG_USER_SCRIPT_CONFIG + "/Script", doc,
      null, 7 /* XPathResult.ORDERED_NODE_SNAPSHOT_TYPE */, null);
  let nodes = [];
  for (let i = 0, node = null; node = snapshot.snapshotItem(i); i++) {
    nodes.push(node);
  }
  return nodes;
}

/**
 * Writes one file over and over, so that the newest text is what stays:
 * a write finished on another thread after a newer one is in place (the
 * quit's, written at once) is dropped, where it used to put its older
 * text back.
 *
 * @param {nsIFile} aFile
 */
function OrderedFileWriter(aFile) {
  this.file = aFile;
  // Writes started, and the newest of them in place.
  this._started = 0;
  this._landed = 0;
}

/**
 * @param {string}   aText
 * @param {boolean}  aNow - On this thread, done when this returns.
 * @param {Function} [aCallback] - (error, superseded).
 */
OrderedFileWriter.prototype.write = function (aText, aNow, aCallback) {
  let number = ++this._started;
  let writer = this;
  if (aNow) {
    let error = writeFileNow(aText, this.file);
    if (!error) {
      this._landed = number;
    }
    if (aCallback) {
      aCallback(error, false);
    }
    return undefined;
  }
  try {
    GM_util.writeToFile(aText, this.file, function (aError, aSuperseded) {
      if (!aError && !aSuperseded) {
        writer._landed = Math.max(writer._landed, number);
      }
      if (aCallback) {
        aCallback(aError, aSuperseded);
      }
    }, {
      "superseded": function () {
        return writer._landed > number;
      },
    });
  } catch (e) {
    // Not even started (no temporary file could be made, say).
    GM_util.logError("Greasemonkey: " + this.file.leafName
        + " couldn't be written: " + e, false);
    if (aCallback) {
      aCallback(e, false);
    }
  }
};

/**
 * Adds aText at the end of aFile (made if missing), on this thread.
 *
 * @param {string}  aText
 * @param {nsIFile} aFile
 * @returns {Error|null}
 */
function appendFileNow(aText, aFile) {
  let stream = Cc["@mozilla.org/network/file-output-stream;1"]
      .createInstance(Ci.nsIFileOutputStream);
  try {
    stream.init(aFile, 0x02 | 0x08 | 0x10 /* write, create, append */,
        GM_CONSTANTS.fileMask, 0);
    let converter = Cc["@mozilla.org/intl/converter-output-stream;1"]
        .createInstance(Ci.nsIConverterOutputStream);
    converter.init(stream, "UTF-8", 0, 0);
    converter.writeString(aText);
    converter.close();
    return null;
  } catch (e) {
    GM_util.logError("Greasemonkey: " + aFile.leafName
        + " couldn't be written: " + e, false);
    try {
      stream.close();
    } catch (e2) {
      // Never opened.
    }
    return e;
  }
}

/**
 * Writes aText to aFile on this thread, through a safe-file stream: the
 * old file stays until the new one is complete.
 *
 * @param {string}  aText
 * @param {nsIFile} aFile
 * @returns {Error|null}
 */
function writeFileNow(aText, aFile) {
  let stream = Cc["@mozilla.org/network/safe-file-output-stream;1"]
      .createInstance(Ci.nsIFileOutputStream);
  try {
    stream.init(aFile, 0x02 | 0x08 | 0x20 /* write, create, truncate */,
        GM_CONSTANTS.fileMask, 0);
    let converter = Cc["@mozilla.org/intl/converter-output-stream;1"]
        .createInstance(Ci.nsIConverterOutputStream);
    converter.init(stream, "UTF-8", 0, 0);
    converter.writeString(aText);
    converter.flush();
    stream.QueryInterface(Ci.nsISafeOutputStream).finish();
    return null;
  } catch (e) {
    GM_util.logError("Greasemonkey: " + aFile.leafName
        + " couldn't be written: " + e, false);
    try {
      stream.close();
    } catch (e2) {
      // Never opened.
    }
    return e;
  }
}
