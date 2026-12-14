/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// VERSION 1.1.21

this.paneSession = {
	manualAction: false,
	migratedBackupFile: null,
	_quickaccess: null,

	filestrings: {
		manual: objName+'-manual'
	},

	filenames: {
		previous: /^previous.json(lz4)$/,
		recovery: /^recovery.json(lz4)$/,
		recoveryBackup: /^recovery.bak(lz4)$/,
		upgrade: /^upgrade.jsonlz4-[0-9]{14}$/,
		tabMixPlus: /^tabmix_sessions-[0-9]{4}-[0-9]{2}-[0-9]{2}.rdf$/,
		manual: /^tabGroups-manual-[0-9]{8}-[0-9]{6}.json(lz4)?$/,
		update: /^tabGroups-update.js-[0-9]{13,14}.json(lz4)?$/,
		SSS: /^tabGroups-SSS-[0-9]{8}-[0-9]{6}.json(lz4)?$/
	},

	// some things needed to import from tab mix plus sessions
	TabmixSessionManager: null,
	TabmixConvertSession: null,
	RDFService: null,

	// backups are placed in profileDir/sessionstore-backups folder by default, where all other session-related backups are saved
	get backupsPath() { return (async ()=>{
		delete this.backupsPath;
		let profileDir = window.PathUtils?.profileDir ?? await window.PathUtils?.getProfileDir();
		this.backupsPath = window.PathUtils.join(profileDir, "sessionstore-backups");
		return this.backupsPath;
	})()},

	get alldataCheckbox() { return $('paneSession-backup-alldata'); },
	get alldata() { return this.alldataCheckbox.checked; },

	get backupBtn() { return $('paneSession-backup-button'); },
	get importBtn() { return $('paneSession-import-button'); },
	get loadFromFile() { return $('paneSession-load-from-file'); },
	get backups() { return $('paneSession-load-menu'); },
	get restoreHereBtn() { return $('paneSession-restore-here-button'); },
	get restoreInNewBtn() { return $('paneSession-restore-in-new-button'); },

	get clearBtn1() { return $('paneSession-clear-button-1'); },
	get clearBtn2() { return $('paneSession-clear-button-2'); },
	get clearBtn3() { return $('paneSession-clear-button-3'); },

	get tabList() { return $('paneSession-restore-tabList'); },
	get invalidNotice() { return $('paneSession-restore-invalid'); },
	get importfinishedNotice() { return $('paneSession-restore-finished'); },
	get autoloadedNotice() { return $('paneSession-backup-autoloaded'); },
	get clearChecklist() { return $('paneSession-clear-checklist'); },

	handleEvent: function(e) {
		switch(e.type) {
			case 'command':
				switch(e.target) {
					case this.alldataCheckbox:
						$('paneSession-backup-warning').hidden = !this.alldata;
						break;

					case this.backupBtn:
						this.backup();
						break;

					case this.loadFromFile:
						this.loadBackup();
						break;

					case this.importBtn:
						this.importSelected().catch(Cu.reportError);
						break;

					case this.clearBtn1:
					case this.clearBtn2:
					case this.clearBtn3:
						this.clearData();
						break;

					case this.restoreHereBtn:
						Storage.restore(this.State).catch(Cu.reportError);
						break;

					case this.restoreInNewBtn:
						this.restoreInNewWindow().catch(Cu.reportError);
						break;
				}
				break;

			// tree handlers
			case 'keydown':
				switch(e.key) {
					case " ":
						// Don't scroll the page when un/checking an item.
						e.preventDefault();
						// no break; continue to "Enter"

					case "Enter":
						this.toggleRowChecked(this.tabList.currentIndex);
						break;
				}
				break;

			case 'click':
			case 'dblclick':
				if(e.button != 0) { break; }

				let id = (e.type == 'click') ? "paneSession-restore-restore" : "paneSession-restore-title";
				let cell = treeView.treeBox.getCellAt(e.clientX, e.clientY);
				if(cell.col && cell.col.id == id) {
					this.toggleRowChecked(cell.row);
				}
				break;

			case 'popupshowing':
				this.buildBackupsMenu();
				break;
		}
	},

	init: function() {
		Listeners.add(this.alldataCheckbox, 'command', this);
		Listeners.add(this.backupBtn, 'command', this);
		Listeners.add(this.loadFromFile, 'command', this);
		Listeners.add(this.backups, 'popupshowing', this);
		Listeners.add(this.importBtn, 'command', this);
		Listeners.add(this.clearBtn1, 'command', this);
		Listeners.add(this.clearBtn2, 'command', this);
		Listeners.add(this.clearBtn3, 'command', this);
		Listeners.add(this.tabList, 'keydown', this, true);
		Listeners.add(this.tabList, 'click', this);
		Listeners.add(this.tabList, 'dblclick', this);
		Listeners.add(this.restoreHereBtn, 'command', this);
		Listeners.add(this.restoreInNewBtn, 'command', this);
		this.backupsPath;
	},

	uninit: function() {
		Timers.cancel('resetClear');

		Listeners.remove(this.alldataCheckbox, 'command', this);
		Listeners.remove(this.backupBtn, 'command', this);
		Listeners.remove(this.loadFromFile, 'command', this);
		Listeners.remove(this.backups, 'popupshowing', this);
		Listeners.remove(this.importBtn, 'command', this);
		Listeners.remove(this.clearBtn1, 'command', this);
		Listeners.remove(this.clearBtn2, 'command', this);
		Listeners.remove(this.clearBtn3, 'command', this);
		Listeners.remove(this.tabList, 'keydown', this, true);
		Listeners.remove(this.tabList, 'click', this);
		Listeners.remove(this.tabList, 'dblclick', this);
		Listeners.remove(this.restoreHereBtn, 'command', this);
		Listeners.remove(this.restoreInNewBtn, 'command', this);
	},

	backup: function() {
		controllers.showFilePicker(Ci.nsIFilePicker.modeSave, this.filestrings.manual, async (aFile) => {
			try {
				let backup = SessionState.createBackup(SessionStore.getCurrentState(true), this.alldata);
				if(backup.errors.length) { throw backup.errors[0]; }
				if(!backup.state.windows.length) { throw new Error("No public windows to back up"); }
				await window.IOUtils.writeJSON(aFile.path, backup.state, backupOptions(aFile.path));
				// Load the newly created file in the Restore Tab Groups block,
				// so that the user can confirm all the tabs and groups were backed up properly.
				// We read from the newly created file so that we're sure to show the info that was actually saved,
				// and not the info that's still in memory.
				this.loadSessionFile(aFile, false);
			}
			catch(ex) { Cu.reportError(ex); }
		}, this.backupsPath, true);
	},

	// If at any point this fails, it simply doesn't add the corresponding item to the menu
	// (if it fails here it's unlikely it will work when actually loading groups from these files anyway).
	buildBackupsMenu: async function() {
		let quickaccess = this._quickaccess = new Set();

		// Always clean up old entries.
		let child = this.backups.firstChild;
		while(child) {
			let next = child.nextSibling;
			if(!child.id) {
				child.remove();
			} else if(child != this.loadFromFile) {
				child.hidden = true;
			}
			child = next;
		}

		let profileDir = window.PathUtils?.profileDir ?? await window.PathUtils?.getProfileDir();
		if(this._quickaccess != quickaccess) { return; }

		// Don't throw immediately if any iteration fails, run all it can to add all the possible (valid) items.
		let exn = null;

		// iterate through all files in sessionstore-backups folder and add an item for each (valid) one
		let iterator;
		try {
			iterator = await window.IOUtils.getChildren(this.backupsPath);
			if(this._quickaccess != quickaccess) { return; }
			iterator.forEach((file) => {
				// a copy of the current session, for crash-protection
				if(this.filenames.recovery.test(window.PathUtils.filename(file))) {
					this.checkRecoveryFile(quickaccess, file, 'sessionRecovery', 'recovery');
				}
				// another crash-protection of the current session
				else if(this.filenames.recoveryBackup.test(window.PathUtils.filename(file)) || this.filenames.SSS.test(window.PathUtils.filename(file))) {
					this.checkRecoveryFile(quickaccess, file, 'recoveryBackup', 'recovery');
				}
				// the previous session
				else if(this.filenames.previous.test(window.PathUtils.filename(file))) {
					this.checkRecoveryFile(quickaccess, file, 'previousSession', 'recovery');
				}
				// backups made when Firefox updates itself
				else if(this.filenames.upgrade.test(window.PathUtils.filename(file))) {
					this.checkRecoveryFile(quickaccess, file, 'upgradeBackup', 'upgrade');
				}
				// backups created when the add-on is updated
				else if(this.filenames.update.test(window.PathUtils.filename(file))) {
					this.checkRecoveryFile(quickaccess, file, 'addonUpdateBackup', 'upgrade');
				}
				// this could be one of the backups manually created by the user, try to load it and see if we recognize it
				else if(this.filenames.manual.test(window.PathUtils.filename(file))) {
					this.checkRecoveryFile(quickaccess, file, 'manualBackup', 'manual');
				}
			});
		}
		catch(ex) {
			exn = exn || ex;
		}
		// Let's look for Tab Mix Plus's sessions and try to import from those as well.
		try {
			let addon = await AddonManager.getAddonByID('{dc572301-7619-498c-a57d-39143191b318}');
			if(this._quickaccess != quickaccess) { return; }
			if(addon && addon.isActive && Cc["@mozilla.org/rdf/rdf-service;1"]) {
				if(!this.TabmixSessionManager) {
					this.TabmixSessionManager = gWindow.TabmixSessionManager;
					this.TabmixConvertSession = gWindow.TabmixConvertSession;
					this.RDFService = Cc["@mozilla.org/rdf/rdf-service;1"].getService(Ci.nsIRDFService);
				}

				let tmpiterator;
				let tmpdir = window.PathUtils.join(profileDir, "sessionbackups");
				try {
					tmpiterator = await window.IOUtils.getChildren(tmpdir);
					if(this._quickaccess != quickaccess) { return; }
					tmpiterator.forEach((file) => {
						if(this.filenames.tabMixPlus.test(window.PathUtils.filename(file))) {
							this.checkTabMixPlusFile(quickaccess, file);
						}
					});
				}
				catch(ex) {
					exn = exn || ex;
				}
			}
		}
		catch(ex) {
			exn = exn || ex;
		}

		if(exn) { Cu.reportError(exn); }
	},

	readBackup: function(path) {
		return window.IOUtils.readJSON(path, /\.(?:bak|json)lz4(?:-\d+)?$/i.test(path) ? { decompress: true, decrypt: 'sessionstore' } : null);
	},

	checkRecoveryFile: async function(aQuickaccess, aPath, aName, aWhere) {
		try {
			let state = await this.readBackup(aPath);
			this.verifyState(aQuickaccess, state, aPath, aName, aWhere);
		}
		catch(ex) {
			Cu.reportError(ex);
		}
	},

	checkTabMixPlusFile: function(aQuickaccess, aFile) {
		let tmpDATASource;
		try { tmpDATASource = this.TabmixSessionManager.DATASource; }
		catch(ex) { Cu.reportError(ex); return; }
		try {
			let path = window.PathUtils.toFileURI(aFile);
			this.TabmixSessionManager.DATASource = this.RDFService.GetDataSourceBlocking(path);

			// Each TMP file can hold several sessions.
			let sessions = this.TabmixSessionManager.getSessionList();
			for(let session of sessions.path) {
				try {
					this.verifyState(aQuickaccess, this.getStateForTabMixPlusData(session), { path, session }, 'tabMixPlus', 'tabMixPlus');
				}
				catch(ex) { Cu.reportError(ex); }
			}
		}
		catch(ex) {
			Cu.reportError(ex);
		}
		// Always make sure we restore TMP's current session state if there's one.
		finally {
			try { this.TabmixSessionManager.DATASource = tmpDATASource; }
			catch(ex) { Cu.reportError(ex); }
		}
	},

	getStateForTabMixPlusData: function(session) {
		let state = this.TabmixConvertSession.getSessionState(session);
		if(!state.tabsCount) { return state; }

		// TMP doesn't retrieve a lastUpdate value here, we need to get it ourselves
		let node = this.RDFService.GetResource(session);
		state.session = {
			lastUpdate: this.TabmixSessionManager.getLiteralValue(node, "timestamp", 0)
		};
		if(!state.session.lastUpdate) {
			let container = this.TabmixSessionManager.initContainer(node);
			let windowEnum = container.GetElements();
			while(windowEnum.hasMoreElements()) {
				let windowNode = windowEnum.getNext();
				let timestamp = this.TabmixSessionManager.getLiteralValue(windowNode, "timestamp", 0);
				state.session.lastUpdate = Math.max(state.session.lastUpdate, timestamp);
			}
		}

		return state;
	},

	verifyState: function(aQuickaccess, aState, aFile, aName, aWhere) {
		if(this._quickaccess != aQuickaccess) { return; }
		if(aState.session) {
			// Some sessions may not be modified between files, so they're essentially duplicates spread out over several files.
			// There's no need to show these in the quick access menu.
			let stateStr = JSON.stringify(aState);
			if(!aQuickaccess.has(stateStr)) {
				let date = aState.session.lastUpdate;
				this.createBackupEntry(aFile, aName, date, aWhere);
				aQuickaccess.add(stateStr);
			}
		}
	},

	createBackupEntry: function(aPath, aName, aDate, aWhere) {
		let date = new Date(aDate).toLocaleString();

		let item = document.createXULElement('menuitem');
		item.setAttribute('label', Strings.get('options', aName, [ [ '$date', date ] ]));
		item._date = aDate;
		item.handleEvent = (e) => {
			this.loadSessionFile(aPath, true, aWhere);
		};
		item.addEventListener('command', item);

		// make sure we unhide the separator for this category of backup entries
		let sibling = $('paneSession-load-separator-'+aWhere);
		sibling.hidden = false;

		// try to sort by date desc within this category
		while(sibling.nextSibling) {
			if(sibling.nextSibling.nodeName == 'menuseparator' || aDate <= sibling.nextSibling._date) { break; }
			sibling = sibling.nextSibling;
		}

		this.backups.insertBefore(item, sibling.nextSibling);
	},

	loadBackup: function() {
		controllers.showFilePicker(Ci.nsIFilePicker.modeOpen, null, (aFile) => {
			this.loadSessionFile(aFile, true);
		}, this.backupsPath, true);
	},

	loadSessionFile: async function(aFile, aManualAction, aSpecial) {
		let load = this._loadSessionFile = {};
		this.State = null;
		treeView.data = [];
		this.invalidNotice.hidden = true;
		this.tabList.hidden = true;
		this.importBtn.hidden = true;
		this.restoreHereBtn.hidden = true;
		this.restoreInNewBtn.hidden = true;
		this.autoloadedNotice.hidden = true;
		this.importfinishedNotice.hidden = true;
		this.manualAction = aManualAction;

		try {
			let state;
			if(aSpecial == 'tabMixPlus') {
				let tmpDATASource = this.TabmixSessionManager.DATASource;
				try {
					this.TabmixSessionManager.DATASource = this.RDFService.GetDataSourceBlocking(aFile.path);
					state = this.getStateForTabMixPlusData(aFile.session);
				} finally {
					this.TabmixSessionManager.DATASource = tmpDATASource;
				}
			} else {
				state = await this.readBackup(aFile.path || aFile);
			}
			if(this._loadSessionFile != load) { return; }
			Storage.validateSession(state);
			state = publicSession(state);
			if(!state.windows.length) { throw new Error("No public windows to restore"); }
			// Firefox accepts only local tab icons. Use the active page's cached data without fetching remote icons.
			let icons = new Map();
			function localIcon(image) {
				return typeof image == "string" && /^(chrome|about|resource|data):.+/.test(image);
			}
			function prepareTab(tab) {
				tab.index = SessionState.historyIndex(tab);
				if(!("image" in tab) || localIcon(tab.image)) { return; }
				delete tab.image;
				let url = tab.entries?.[tab.index - 1]?.url;
				if(!url) { return; }
				if(!icons.has(url)) { icons.set(url, []); }
				icons.get(url).push(tab);
			}
			function prepareClosed(closed) {
				if(closed.state && !localIcon(closed.image)) { delete closed.image; }
				prepareTab(closed.state || closed);
			}
			for(let win of state.windows.concat(state._closedWindows || [])) {
				win.tabs.forEach(prepareTab);
				win._closedTabs?.forEach(prepareClosed);
				for(let group of win.closedGroups || []) { group.tabs.forEach(prepareClosed); }
			}
			for(let group of state.savedGroups || []) { group.tabs.forEach(prepareClosed); }
			await Promise.allSettled(Array.from(icons, async ([url, tabs]) => {
				let icon = (await PlacesUtils.favicons.getFaviconForPage(PlacesUtils.toURI(url)))?.dataURI?.spec;
				if(localIcon(icon)) { for(let tab of tabs) { tab.image = icon; } }
			}));
			if(this._loadSessionFile != load) { return; }
			this.State = JSON.parse(JSON.stringify(state));
			this.readState(state);
		}
		catch(ex) {
			if(this._loadSessionFile != load) { return; }
			Cu.reportError(ex);
			this.invalidNotice.hidden = false;
		}
	},

	readState: function(state) {
		let pinnedGroupIdx = 0;
		let tabGroupIdx = 0;
		let windowIdx = 0;
		let incomplete = false;
		let windowStrings = new window.Localization(["browser/aboutSessionRestore.ftl"], true);

		treeView.data = [];
		for(let win of state.windows) {
			++windowIdx;
			if(!win.tabs?.length) { incomplete = true; continue; }
			let windowData = {
				label: windowStrings.formatValueSync("restore-page-window-label", { windowNumber: windowIdx }),
				open: true,
				checked: this.manualAction,
				groups: [],
				_window: win
			};

			let groups;
			let activeGroupId;
			try {
				let winGroups = JSON.parse(win.extData[Storage.kGroupsIdentifier]);
				groups = JSON.parse(win.extData[Storage.kGroupIdentifier]);
				if(winGroups.activeGroupId in groups) {
					activeGroupId = winGroups.activeGroupId;
				}
				// create a group specific for tabs without groups information (if any)
				else {
					let newGroupId = 1;
					while(newGroupId in groups) {
						newGroupId++;
					}
					activeGroupId = newGroupId;
					groups[activeGroupId] = { id: activeGroupId };
				}
			}
			catch(ex) {
				Services.console.logStringMessage(ex.name+': '+ex.message);

				// groups data is corrupted or missing, consider the whole window its own group
				activeGroupId = 1;
				groups = {
					1: { id: 1 }
				};
			}

			let pinned = [];
			let tabs = [];
			for(let tab of win.tabs) {
				let entry = SessionState.activeEntry(tab);
				if(!entry) { incomplete = true; continue; }
				let item = { label: entry.title || entry.url, checked: this.manualAction, src: tab.image || null, _tab: tab };
				if(tab.pinned) {
					pinned.push(item);
				} else {
					try {
						tab._tabData = JSON.parse(tab.extData[Storage.kTabIdentifier]);
						if(!tab._tabData.groupID || !(tab._tabData.groupID in groups)) {
							// if the stored groupID does not exist in within the groups, default to the active group
							throw "Tab has an invalid groupID attached!";
						}
					}
					catch(ex) {
						Services.console.logStringMessage(ex.name+': '+ex.message);

						// I think it's possible that tabs created while TabView is closed could somehow skip the group registration.
						// Even if not, we squeeze in any ungrouped tabs into the "current" group of that window,
						// as that's the most likely case, or at least the most logical step to take in their case.
						tab._tabData = { groupID: activeGroupId };
					}
					tabs.push(item);
				}
			}

			// show pinned tabs as if they had their own group
			if(pinned.length) {
				let label = Strings.get('TabView', 'restorePinned', [
					[ '$idx', ++pinnedGroupIdx ],
					[ '$tabs', pinned.length ]
				], pinned.length);
				windowData.groups.push(this.createGroupItem(pinnedGroupIdx, label, null, windowData, pinned));
			}

			// now divide the existing tab data into their own groups
			if(tabs.length) {
				for(let groupId in groups) {
					let groupTabs = tabs.filter(item => item._tab._tabData.groupID == groupId);
					// we only show group items for groups that actually have tabs
					if(groupTabs.length) {
						++tabGroupIdx;
						let group = groups[groupId];
						let label = group.title;
						if(label) {
							label = Strings.get('TabView', 'restoreNamedGroup', [
								[ '$name', label ],
								[ '$tabs', groupTabs.length ]
							], groupTabs.length);
						} else {
							label = Strings.get('TabView', 'restoreUnnamedGroup', [
								[ '$idx', tabGroupIdx ],
								[ '$tabs', groupTabs.length ]
							], groupTabs.length);
						}
						windowData.groups.push(this.createGroupItem(tabGroupIdx, label, group, windowData, groupTabs));
					}
				}
			}

			if(windowData.groups.length) {
				treeView.data.push(windowData);
				for(let group of windowData.groups) {
					treeView.data.push(group, ...group.tabs);
				}
			}
		}

		if(treeView.data.length) {
			this.invalidNotice.hidden = true;
			this.tabList.hidden = false;
			this.importBtn.hidden = false;
			this.restoreHereBtn.hidden = incomplete;
			this.restoreInNewBtn.hidden = incomplete;
			this.tabList.view = treeView;
			this.tabList.view.selection.select(0);
			if(this.manualAction) {
				this.tabList.scrollIntoView();
			}
		}
		else {
			this.invalidNotice.hidden = false;
			this.tabList.hidden = true;
			this.importBtn.hidden = true;
			this.restoreHereBtn.hidden = true;
			this.restoreInNewBtn.hidden = true;
		}
		this.autoloadedNotice.hidden = this.manualAction;
		this.importfinishedNotice.hidden = true;
	},

	createGroupItem: function(aIdx, aLabel, aGroup, aWindowData, tabs) {
		let group = {
			label: aLabel,
			open: true,
			checked: this.manualAction,
			ix: aIdx,
			tabs,
			parent: aWindowData
		};
		if(!aGroup) {
			group.pinned = true;
		} else {
			group._group = aGroup;
		}
		for(let item of tabs) { item.parent = group; }
		return group;
	},

	sessionIds: function() {
		return { nextSplitViewId: typeof Storage._scope.SessionStore.getNextSplitViewId == "function" ? () => Storage._scope.SessionStore.getNextSplitViewId() : null, nextNativeGroupId: () => Services.uuid.generateUUID().toString() };
	},

	importSelected: async function() {
		if(!treeView.data.some(item => item.groups?.some(SessionState.isImportGroup))) { return; }
		let win = gWindow, load = this._loadSessionFile;
		let view = win[objName].TabView;
		let previous = new Map(), writes = new Map();
		let initial = new Set(win.gBrowser.tabs);
		view._deinitFrame();
		try {
			SessionStore.ensureInitialized(win);
			for(let key of [Storage.kGroupIdentifier, Storage.kGroupsIdentifier]) {
				previous.set(key, SessionStore.getCustomWindowValue(win, key));
			}
			let groups = JSON.parse(previous.get(Storage.kGroupIdentifier) || "{}");
			let items = JSON.parse(previous.get(Storage.kGroupsIdentifier) || "{}");
			if(!Storage.isRecord(groups) || !Storage.isRecord(items)) {
				throw new Error("Invalid destination group metadata");
			}
			let plan = SessionState.prepareImport(treeView.data, groups, items, this.sessionIds());
			if(plan.groups.length) {
				for(let group of plan.groups) { groups[group.id] = group; }
				writes.set(Storage.kGroupIdentifier, JSON.stringify(groups));
				writes.set(Storage.kGroupsIdentifier, JSON.stringify(plan.groupItems));
			}
			for(let [key, value] of writes) {
				SessionStore.setCustomWindowValue(win, key, value);
				if(SessionStore.getCustomWindowValue(win, key) !== value) { throw new Error("Failed to save " + key); }
			}

			let restoreTMP = Prefs.openTabNext;
			let pending, remaining = plan.windowState.tabs.length;
			try {
				if(restoreTMP) { Prefs.openTabNext = false; }
				pending = Storage.restore({ windows: [plan.windowState] }, win, false);
			}
			finally {
				if(restoreTMP) { Prefs.openTabNext = true; }
			}
			await pending;
			// Firefox can reorder tabs. Match new arrivals against the planned count for each group.
			for(let tab of win.gBrowser.tabs) {
				if(initial.has(tab)) { continue; }
				remaining--;
				if(tab.pinned) { continue; }
				let id = Storage.getTabData(tab)?.groupID;
				let count = plan.groupCounts.get(id);
				if(!count) { throw new Error("Unexpected imported tab group"); }
				plan.groupCounts.set(id, count - 1);
			}
			if(remaining) { throw new Error("Unexpected imported tab count"); }
			if(plan.groups.length) {
				let saved = Storage.readGroupItemData(win);
				let items = Storage.readGroupItemsData(win);
				if(!(items?.nextID >= plan.groupItems.nextID) || plan.groups.some(group => !saved?.[group.id] || plan.groupCounts.get(group.id))) {
					throw new Error("Missing imported group metadata");
				}
			}
		}
		catch(ex) {
			// Never orphan tabs after a partial restore, or overwrite another writer's changes.
			if(!win.closed && !Array.from(win.gBrowser.tabs).some(tab => !initial.has(tab))) {
				for(let [key, value] of writes) {
					try {
						if(SessionStore.getCustomWindowValue(win, key) !== value) { continue; }
						if(previous.get(key)) { SessionStore.setCustomWindowValue(win, key, previous.get(key)); }
						else { SessionStore.deleteCustomWindowValue(win, key); }
					}
					catch(error) { Cu.reportError(error); }
				}
			}
			if(!win.closed) { view._initFrame(); }
			throw ex;
		}
		if(window.closed || this._loadSessionFile != load) { return; }

		this.autoloadedNotice.hidden = true;
		this.invalidNotice.hidden = true;
		this.tabList.hidden = true;
		this.importBtn.hidden = true;
		this.restoreHereBtn.hidden = true;
		this.restoreInNewBtn.hidden = true;
		this.importfinishedNotice.hidden = false;
		this.importfinishedNotice.scrollIntoView();
	},

	restoreInNewWindow: async function() {
		let openerWindow = gWindow;
		Storage.validateSession(this.State);
		let state = SessionState.prepareRestore(this.State, this.sessionIds());
		let { BrowserWindowTracker } = ChromeUtils.importESModule("resource:///modules/BrowserWindowTracker.sys.mjs");
		let isPrivate = PrivateBrowsing.isPrivate(openerWindow);
		if(!state.windows.some(w => Storage.matchesWindow(w, { isPrivate }))) {
			throw new Error("No compatible destination window for this session");
		}
		let win = await BrowserWindowTracker.promiseOpenWindow({ openerWindow, private: isPrivate });
		await Storage.restore(state, win);

		this.autoloadedNotice.hidden = true;
		this.invalidNotice.hidden = true;
		this.tabList.hidden = true;
		this.importBtn.hidden = true;
		this.restoreHereBtn.hidden = true;
		this.restoreInNewBtn.hidden = true;
	},

	toggleRowChecked: function(aIx) {
		let checkedState = function(aItems) {
			return aItems.every(function(aItem) { return aItem.checked === true; }) ? true : aItems.some(function(aItem) { return aItem.checked !== false; }) ? 0 : false;
		};
		let invalidate = function(aItem) {
			let row = treeView.data.indexOf(aItem);
			if(row != -1) { treeView.treeBox.invalidateRow(row); }
		};
		let setChecked = function(aItem, aChecked) {
			aItem.checked = aChecked;
			invalidate(aItem);
			for(let child of aItem.groups || aItem.tabs || []) {
				setChecked(child, aChecked);
			}
		};

		let item = treeView.data[aIx];
		setChecked(item, !item.checked);
		for(let parent = item.parent; parent; parent = parent.parent) {
			parent.checked = checkedState(parent.groups || parent.tabs);
			invalidate(parent);
		}
	},

	clearData: function() {
		let phase = this.clearChecklist.getAttribute('phase');
		switch(phase) {
			case '1':
				setAttribute(this.clearChecklist, 'phase', '2');
				this.resetClear();
				break;

			case '2':
				setAttribute(this.clearChecklist, 'phase', '3');
				this.resetClear();
				break;

			case '3':
				Timers.cancel('resetClear');
				setAttribute(this.clearChecklist, 'phase', '1');
				try {
					let state = SessionState.removeTabGroups(JSON.parse(SessionStore.getBrowserState()));
					return Storage.restore(state).catch(Cu.reportError);
				}
				catch(ex) { Cu.reportError(ex); }
				break;
		}
	},

	// reset the clear block after a few seconds, to ensure the user actually wants to clear the data
	resetClear: function() {
		Timers.init('resetClear', () => {
			setAttribute(this.clearChecklist, 'phase', '1');
		}, 10000);
	},

};

// adapted from http://mxr.mozilla.org/mozilla-central/source/browser/components/sessionstore/content/aboutSessionRestore.js
this.treeView = {
	data: [],
	treeBox: null,
	selection: null,

	get rowCount() { return this.data.length; },
	setTree: function(treeBox) { this.treeBox = treeBox; },
	getCellText: function(idx, column) { return this.data[idx].label; },
	isContainer: function(idx) { return "open" in this.data[idx]; },
	getCellValue: function(idx, column) { return this.data[idx].checked; },
	isContainerOpen: function(idx) { return this.data[idx].open; },
	isContainerEmpty: function(idx) { return false; },
	isSeparator: function(idx) { return false; },
	isSorted: function() { return false; },
	isEditable: function(idx, column) { return false; },
	canDrop: function(idx, orientation, dt) { return false; },
	getLevel: function(idx) {
		let level = 0;
		for(let item = this.data[idx]; item.parent; item = item.parent) { level++; }
		return level;
	},

	getParentIndex: function(idx) {
		return this.data.indexOf(this.data[idx].parent);
	},

	hasNextSibling: function(idx, after) {
		let thisLevel = this.getLevel(idx);
		for(let t = after +1; t < this.data.length; t++) {
			if(this.getLevel(t) <= thisLevel) {
				return this.getLevel(t) == thisLevel;
			}
		}
		return false;
	},

	toggleOpenState: function(idx) {
		if(!this.isContainer(idx)) { return; }

		let item = this.data[idx];
		if(item.open) {
			// remove this group's tab rows from the view
			let thisLevel = this.getLevel(idx);
			let t;
			for(t = idx +1; t < this.data.length && this.getLevel(t) > thisLevel; t++);
			let deletecount = t -idx -1;
			this.data.splice(idx +1, deletecount);
			this.treeBox.rowCountChanged(idx +1, -deletecount);
		}
		else {
			// add this item's visible descendants back to the view
			let toinsert = [];
			if(item.groups) {
				for(let group of item.groups) {
					toinsert.push(group);
					if(group.open) { toinsert.push(...group.tabs); }
				}
			}
			else {
				toinsert = item.tabs;
			}
			this.data.splice(idx +1, 0, ...toinsert);
			this.treeBox.rowCountChanged(idx +1, toinsert.length);
		}
		item.open = !item.open;
		this.treeBox.invalidateRow(idx);
	},

	getCellProperties: function(idx, column) {
		if(column.id == "paneSession-restore-restore" && this.isContainer(idx) && this.data[idx].checked === 0) {
			return "partial";
		}
		if(column.id == "paneSession-restore-title") {
			return this.getImageSrc(idx, column) ? "icon" : "noicon";
		}
		return "";
	},

	getRowProperties: function(idx) {
		let item = this.data[idx];
		let groupState = item.tabs ? item : item.parent;
		if(groupState && groupState.tabs && groupState.ix % 2 != 0) {
			return "alternate";
		}

		return "";
	},

	getImageSrc: function(idx, column) {
		if(column.id == "paneSession-restore-title") {
			return this.data[idx].src || null;
		}
		return null;
	},

	getProgressMode: function(idx, column) {},
	cycleHeader: function(column) {},
	cycleCell: function(idx, column) {},
	selectionChanged: function() {},
	performAction: function(action) {},
	performActionOnCell: function(action, index, column) {},
	getColumnProperties: function(column) { return ""; }
};


Modules.LOADMODULE = function() {
	Modules.load('SessionState');
	paneSession.init();
};

Modules.UNLOADMODULE = function() {
	paneSession.uninit();
	Modules.unload('SessionState');
};
