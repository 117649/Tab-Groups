/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// VERSION 1.2.7

this.Storage = {
	kGroupIdentifier: "tabview-group",
	kGroupsIdentifier: "tabview-groups",
	kTabIdentifier: "tabview-tab",
	kUIIdentifier: "tabview-ui",

	_migrationScope: null,
	_scope: null,

	isRecord: value => value && typeof value == "object" && !Array.isArray(value),

	// setBrowserState closes other windows before iterating closed tabs and groups.
	validateSession: function(state) {
		let record = this.isRecord;
		let list = (value, valid = record) => value == null || (Array.isArray(value) && value.every(valid));
		let tab = t => record(t) && (!t.extData || record(t.extData)) && list(t.entries, entry => typeof entry?.url == "string" && entry.url);
		let closed = item => record(item) && (item.state ? tab(item.state) : Array.isArray(item.entries) && tab(item));
		let group = g => record(g) && Array.isArray(g.tabs) && g.tabs.every(closed) && list(g.splitViews);
		let windowState = w => record(w) && Array.isArray(w.tabs) && w.tabs.every(tab) && (!w.args || record(w.args))
			&& (!w.extData || record(w.extData)) && list(w._closedTabs, closed) && list(w.closedGroups, group)
			&& list(w.groups) && list(w.splitViews) && list(w.cookies);
		if(!Array.isArray(state?.windows) || !state.windows.every(windowState) || !list(state._closedWindows, windowState)
		|| !list(state.savedGroups, group) || !list(state.cookies)) {
			throw new Error("Invalid session state");
		}
		for(let key of ["lastSessionState", "deferredInitialState"]) {
			if(state[key] != null) { this.validateSession(state[key]); }
		}
	},

	matchesWindow: function(win, current) {
		let args = current.args ?? {}, previous = win.args ?? {};
		return ["isPrivate", "isPopup", "isTaskbarTab"].every(key => !!win[key] == !!current[key])
			&& Object.keys(args).length == Object.keys(previous).length
			&& Object.entries(args).every(([key, value]) => previous[key] == value);
	},

	// Firefox submits the restore synchronously but applies tabs and window metadata later.
	restore: async function(state, win, overwrite = true) {
		this.validateSession(state);
		let browser = !win;
		if(browser) {
			let { BrowserWindowTracker } = ChromeUtils.importESModule("resource:///modules/BrowserWindowTracker.sys.mjs");
			win = BrowserWindowTracker.getTopWindow({ allowPopups: true });
		}
		let current = this.readWindowState(win).windows[0];
		if(!state.windows.length || state.windows.some(w => !w.tabs.length || (w.isAIWindow && !w.tabs[w.selected - 1]))) {
			throw new Error("No tabs to restore");
		}
		if(overwrite) {
			let windows = state.windows.slice();
			let first = windows.findIndex(w => this.matchesWindow(w, current));
			if(first < 0) { throw new Error("No compatible destination window for this session"); }
			let selected = windows[state.selectedWindow - 1];
			windows.unshift(...windows.splice(first, 1));
			state = { ...state, windows, selectedWindow: windows.indexOf(selected) + 1 };
		} else {
			// SessionStore replaces closed group history even when it appends the new tabs.
			for(let key of ["closedGroups", "lastClosedTabGroupId", "_lastClosedTabGroupCount"]) {
				if(key in current) { state.windows[0][key] = current[key]; }
			}
		}

		let topic = "sessionstore-browser-state-restored";
		let expected = state.windows[0].tabs.length + (overwrite ? 0 : win.gBrowser.tabs.length);
		if(this._cancelRestore || current.busy) { throw new Error("A session restore is already in progress"); }
		let saved = browser && Array.isArray(state.savedGroups) && JSON.parse(JSON.stringify(state.savedGroups));
		let changed = [];
		let timer, started = false, restored = false;
		let start = () => {
			if(started) { this._cancelRestore(); }
			started = true;
		};
		let finish, complete, cancel;
		let cleanup = () => {
			if(this._cancelRestore !== cancel) { return; }
			delete this._cancelRestore;
			if(browser) { Observers.remove(complete, topic); }
			win.clearTimeout(timer);
			win.removeEventListener("SSWindowRestoring", start);
			win.removeEventListener("SSWindowRestored", finish);
			win.removeEventListener("unload", cancel);
			for(let group of changed) {
				try { if(group.isConnected !== false) { group.saveOnWindowClose = true; } }
				catch(ex) { Cu.reportError(ex); }
			}
		};
		try {
			await new Promise((resolve, reject) => {
				cancel = this._cancelRestore = () => {
					cleanup();
					reject(new Error("Session restore did not complete"));
				};
				finish = () => {
					if(!started || win.gBrowser.tabs.length != expected) { cancel(); return; }
					restored = true;
					if(!browser) { resolve(); }
				};
				complete = () => restored ? resolve() : cancel();
				win.addEventListener("SSWindowRestoring", start);
				win.addEventListener("SSWindowRestored", finish);
				win.addEventListener("unload", cancel);
				timer = win.setTimeout(cancel, 60000);
				if(browser) { Observers.add(complete, topic); }
				if(saved) {
					Windows.callOnAll(w => {
						for(let group of w.gBrowser?.tabGroups || []) {
							if(group.saveOnWindowClose) {
								changed.push(group);
								group.saveOnWindowClose = false;
							}
						}
					}, "navigator:browser", null, true);
				}
				let result = browser ? SessionStore.setBrowserState(JSON.stringify(state)) : SessionStore.setWindowState(win, state, overwrite);
				Promise.resolve(result).catch(reject);
			});
			if(saved) {
				let ids = new Set();
				Windows.callOnAll(w => {
					for(let group of w.gBrowser?.tabGroups || []) { ids.add(group.id); }
				}, "navigator:browser", null, true);
				SessionStore.savedGroups.splice(0, Infinity, ...saved.filter(group => !ids.has(group.id)));
			}
		}
		finally { cleanup(); }
	},

	// Saves the data for a single tab.
	saveTab: function(tab, data) {
		SessionStore.setCustomTabValue(tab, this.kTabIdentifier, JSON.stringify(data));
	},

	// Load tab data from session store and return it.
	getTabData: function(tab) {
		try {
			let tabData = SessionStore.getCustomTabValue(tab, this.kTabIdentifier);
			if(tabData) {
				return JSON.parse(tabData);
			}
		}
		catch(ex) { /* getTabValue will fail if the property doesn't exist. */ }

		return null;
	},

	// Returns the current state of the given tab.
	getTabState: function(tab) {
		try {
			let tabState = SessionStore.getTabState(tab);
			if(tabState) {
				return JSON.parse(tabState);
			}
		}
		catch(ex) {}

		return null;
	},

	// Saves the data for a single groupItem, associated with a specific window.
	saveGroupItem: function(win, data) {
		this.saveGroupItems(win, [ data ]);
	},

	saveGroupItems: function(win, items) {
		let existingData = this.readGroupItemData(win) || {};
		for(let data of items) { existingData[data.id] = data; }
		this.saveData(win, this.kGroupIdentifier, existingData);
	},

	// Deletes the data for a single groupItem from the given window.
	deleteGroupItem: function(win, id) {
		let existingData = this.readGroupItemData(win) || {};
		delete existingData[id];
		this.saveData(win, this.kGroupIdentifier, existingData);
	},

	// Returns the data for all groupItems associated with the given window.
	readGroupItemData: function(win) {
		return this.readData(win, this.kGroupIdentifier);
	},

	readWindowState: function(win) {
		let data = SessionStore.getWindowState(win);
		return typeof data == "string" ? JSON.parse(data) : data || undefined;
	},

	// Returns the current busyState for the given window.
	readWindowBusyState: function(win) {
		let state;
		try { state = this.readWindowState(win); }
		catch(ex) {}

		return (state && state.windows[0].busy);
	},

	// Saves the global data for the <GroupItems> singleton for the given window.
	saveGroupItemsData: function(win, data) {
		this.saveData(win, this.kGroupsIdentifier, data);
	},

	// Reads the global data for the <GroupItems> singleton for the given window.
	readGroupItemsData: function(win) {
		return this.readData(win, this.kGroupsIdentifier);
	},

	// Saves the global data for the <UIManager> singleton for the given window.
	saveUIData: function(win, data) {
		this.saveData(win, this.kUIIdentifier, data);
	},

	// Reads the global data for the <UIManager> singleton for the given window.
	readUIData: function(win) {
		return this.readData(win, this.kUIIdentifier);
	},

	// Generic routine for saving data to a window.
	saveData: function(win, id, data) {
		try {
			SessionStore.setCustomWindowValue(win, id, JSON.stringify(data));
		}
		catch(ex) {}
	},

	// Generic routine for reading data from a window.
	readData: function(win, id) {
		try {
			let data = SessionStore.getCustomWindowValue(win, id);
			if(data) {
				return JSON.parse(data);
			}
		}
		catch(ex) {}

		return null;
	}
};

const sessionStorePath = Services.vc.compare(Services.appinfo.version, '156.0a1') < 0
	? 'resource:///modules/sessionstore/' : 'moz-src:///browser/components/sessionstore/';
const ESModSM = sessionStorePath+'SessionMigration.sys.mjs';
Modules.LOADMODULE = function() {
	Modules.load('utils/Listeners');
	Storage._scope = ChromeUtils.importESModule(sessionStorePath+'SessionStore.sys.mjs');
	self.SessionStore = Storage._scope.SessionStore;
	Storage._migrationScope = Cu.Sandbox(Services.scriptSecurityManager.getSystemPrincipal(), {
		sandboxPrototype: Storage,
		// The copied migration module needs IOUtils; sandbox globals are not inherited automatically.
		wantGlobalProperties: ['ChromeUtils', 'IOUtils'],
		wantExportHelpers: true,
	});

	// Firefox reads the saved IDs, then the fallback window, synchronously after this notification.
	Storage._onManualRestore = () => {
		let { BrowserWindowTracker: tracker } = ChromeUtils.importESModule("resource:///modules/BrowserWindowTracker.sys.mjs");
		let { getOrderedWindows, getTopWindow } = tracker;
		let canReuse = win => !(Storage.readGroupItemsData(win)?.totalNumber > 1);

		function ordered(...args) {
			if(tracker.getTopWindow == getTopWindow) { tracker.getTopWindow = topWindow; }
			return getOrderedWindows.apply(this, args).filter(canReuse);
		}
		function topWindow(...args) {
			if(args[0]?.allowPopups) { restore(); }
			let win = getTopWindow.apply(this, args);
			return win && canReuse(win) ? win : null;
		}
		function restore() {
			if(tracker.getOrderedWindows == ordered) { tracker.getOrderedWindows = getOrderedWindows; }
			if(tracker.getTopWindow == topWindow) { tracker.getTopWindow = getTopWindow; }
		}

		tracker.getOrderedWindows = ordered;
		Promise.resolve().then(restore); // Also clean up if Firefox aborts before reading the fallback.
	};
	Observers.add(Storage._onManualRestore, "sessionstore-initiating-manual-restore");

	// SessionWindowUI is shared by all browser windows. Keep Firefox's or Tab Mix's closure intact.
	let { SessionWindowUI } = ChromeUtils.importESModule(sessionStorePath+"SessionWindowUI.sys.mjs");
	let undo = Object.getOwnPropertyDescriptor(SessionWindowUI, "undoCloseTab");
	// A subsequent wrapper may call the method it captured. Keep its delegate immutable.
	if(undo?.configurable && typeof undo.value == "function") {
		let active = new Set();
		function wrap(delegate) {
			function undoCloseTab(win, ...args) {
				if(!active || active.has(win)) { return delegate.call(this, win, ...args); }
				let { gBrowser, TabView } = win;
				let blank = gBrowser.visibleTabs.length == 1 && gBrowser.selectedTab.isEmpty ? gBrowser.selectedTab : null;
				active.add(win);
				try {
					TabView?.prepareUndoCloseTab(blank);
					return delegate.call(this, win, ...args);
				}
				finally {
					active?.delete(win);
					TabView?.afterUndoCloseTab(blank);
				}
			}
			undoCloseTab.toString = () => delegate.toString();
			return undoCloseTab;
		}
		let wrapper = wrap(undo.value);
		let get = () => wrapper;
		Object.defineProperty(SessionWindowUI, "undoCloseTab", {
			configurable: true, enumerable: undo.enumerable, get,
			set: value => {
				if(value == wrapper) { return; }
				undo.value = value;
				wrapper = wrap(value);
			}
		});
		Storage._restoreUndoCloseTab = () => {
			active = null;
			let current = Object.getOwnPropertyDescriptor(SessionWindowUI, "undoCloseTab");
			if(current?.configurable && current.get == get) { Object.defineProperty(SessionWindowUI, "undoCloseTab", undo); }
		};
	}

	Storage._WindowRestoring = e =>{
		let win = e.currentTarget;
		// Deinitialize tab view in any window that will have its session overwritten.
		// Nothing in TabView will be useful anyway, just let it reinistialize if/when necessary later by itself.
		if(win.TabView) {
			win.TabView._deinitFrame();
		}
	}

	Storage._WindowRestored = e => {
		let win = e.currentTarget;
		// Update our button's label, to reflect the groups data in the new/different session.
		if(win.TabView) {
			win.TabView.setButtonLabel();
			win.TabView._initFrame();
		}
	}

	Storage._listenWindow = aWindow => {
		Listeners.add(aWindow, "SSWindowRestoring", Storage._WindowRestoring);
		Listeners.add(aWindow, "SSWindowRestored", Storage._WindowRestored);
	};

	Storage._unlistenWindow = aWindow => {
		Listeners.remove(aWindow, "SSWindowRestoring", Storage._WindowRestoring);
		Listeners.remove(aWindow, "SSWindowRestored", Storage._WindowRestored);
	};

	Windows.callOnAll(Storage._listenWindow, 'navigator:browser');
	Windows.register(Storage._listenWindow, 'domwindowopened', 'navigator:browser');

	(async () => {
		let { SessionMigration } = ChromeUtils.importESModule(ESModSM);
		if (SessionMigration.migrate['_Piggyback_'])
			return;
		var orig = SessionMigration.migrate;
		let scope = Storage._migrationScope;
		let source = await (await window.fetch(ESModSM)).text();
		if(self.Storage?._migrationScope != scope || SessionMigration.migrate != orig) { return; }
		Cu.evalInSandbox(source
			// evalInSandbox accepts scripts, not Firefox 157's static import; older module source passes through unchanged.
			.replace(/^import (\{ XPCOMUtils \}) from ("[^"]+");/m, 'const $1 = ChromeUtils.importESModule($2);')
			.replace(`tab.index = oldTab.index;`, `
        tab.index = Number.isInteger(oldTab.index) && oldTab.index ? Math.max(1, Math.min(tab.entries.length, oldTab.index)) : tab.entries.length;
        // The tabgroup info is in the extData, so we need to get it out.
		if (oldTab.extData && ${JSON.stringify(Storage.kTabIdentifier)} in oldTab.extData) {
		  tab.extData = { [${JSON.stringify(Storage.kTabIdentifier)}]: oldTab.extData[${JSON.stringify(Storage.kTabIdentifier)}] };
		}
        `).replace(`lazy.SessionStore.formatTabStateForSavedGroup(tab);`, `
            lazy.SessionStore.formatTabStateForSavedGroup({ ...tab, index: tab.index - 1 });
          if (tabData) { tabData.state = tab; }`
			).replace(`win.selected = oldWin.selected;`, `
        // There are various tabgroup-related attributes that we need to get out of the session restore data for the window, too.
      if (oldWin.extData) {
        for (let k of Object.keys(oldWin.extData)) {
          if (k.startsWith('tabview-')) {
            win.extData[k] = oldWin.extData[k];
          }
        }
      }

      win.selected = oldWin.selected;`).replace(/\nexport /, '')
			+ `\n_migrationScope.SessionMigration = SessionMigration ;`, scope, null, `${ESModSM}?${objName}.Piggyback`, 1);
		SessionMigration.migrate = scope.SessionMigration.migrate;
		SessionMigration.migrate['_Piggyback_'] = orig;
	})().catch(ex => Cu.reportError(ex));
};

Modules.UNLOADMODULE = function() {
	Observers.remove(Storage._onManualRestore, "sessionstore-initiating-manual-restore");
	Storage._cancelRestore?.();
	Storage._restoreUndoCloseTab?.();
	Windows.unregister(Storage._listenWindow, 'domwindowopened', 'navigator:browser');
	Windows.callOnAll(Storage._unlistenWindow, 'navigator:browser', null, true);
	let { SessionMigration } = ChromeUtils.importESModule(ESModSM);
	if (SessionMigration.migrate['_Piggyback_']) {
		SessionMigration.migrate = SessionMigration.migrate['_Piggyback_']
		delete SessionMigration.migrate['_Piggyback_'];
	}
	try { Cu.nukeSandbox(Storage._migrationScope); } catch(ex) {}
	Storage._migrationScope = null;
};
