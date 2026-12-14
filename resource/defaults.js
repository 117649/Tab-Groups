/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// VERSION 1.4.27

objName = 'tabGroups';
objPathString = 'tabgroups';
addonUUID = 'd9d0e890-860a-11e5-a837-0800200c9a66';

addonUris = {
	homepage: 'https://addons.mozilla.org/firefox/addon/tab-groups-panorama/',
	support: 'https://github.com/Quicksaver/Tab-Groups/issues',
	fullchangelog: 'https://github.com/Quicksaver/Tab-Groups/commits/master',
	email: 'mailto:quicksaver@gmail.com',
	profile: 'https://addons.mozilla.org/firefox/user/quicksaver/',
	api: 'http://fasezero.com/addons/api/tabgroups',
	development: 'http://fasezero.com/addons/'
};

prefList = {
	quickAccessButton: true,
	groupTitleInButton: true,

	displayMode: 'single',
	searchMode: 'highlight',

	showGroupThumbs: true,
	gridDynamicSize: true,
	closeIfEmpty: true,
	sortGroupsByName: false,

	showTabCounter: true,
	stackTabs: true,
	showThumbs: true,
	showUrls: true,
	tileIcons: true,

	tabViewKeycode: 'E',
	tabViewAccel: true,
	tabViewShift: true,
	tabViewAlt: false,
	tabViewCtrl: false,

	quickAccessKeycode: 'none',
	quickAccessAccel: true,
	quickAccessShift: true,
	quickAccessAlt: false,
	quickAccessCtrl: false,

	nextGroupKeycode: '`',
	nextGroupAccel: !DARWIN,
	nextGroupShift: false,
	nextGroupAlt: false,
	nextGroupCtrl: DARWIN,

	previousGroupKeycode: '~',
	previousGroupAccel: !DARWIN,
	previousGroupShift: true,
	previousGroupAlt: false,
	previousGroupCtrl: DARWIN,

	SessionSnapshotEnable: false,
	SessionSnapshotInterval: 15,

	noWarningsAboutSession: false,

	// hidden prefs
	forceBrightText: 0,
	overrideViewportRatio: "",

	// for internal use
	pageAutoChanged: false,
	migratedKeysets: false
};

// If we're initializing in a content process, we don't care about the rest
if (isContent) { throw 'isContent'; }

paneList = [
	["paneTabGroups", true],
	["paneHowTo", true],
	["paneSession", true]
];

function startAddon(window) {
	prepareObject(window);
	window[objName].Modules.load('TabView', window.gBrowserInit);
}

function stopAddon(window) {
	window[objName].Modules.unload('TabView', window.gBrowserInit);
	if(UNLOADED == ADDON_DISABLE || UNLOADED == ADDON_UNINSTALL) {
		let activeGroupId = Storage.readGroupItemsData(window)?.activeGroupId;
		for(let tab of window.gBrowser.tabs) {
			let tabData = Storage.getTabData(tab);
			if(tab.hidden && typeof tabData?.groupID == 'number'
			&& (typeof activeGroupId != 'number' || tabData.groupID != activeGroupId)) { window.gBrowser.showTab(tab); }
		}
	}
	removeObject(window);
}

// SessionStore can return live arrays. Exclude private windows before compact export loses their flags.
function publicSession(state, includeAll = true) {
	let visible = item => !item.isPrivate && !item.state?.isPrivate;
	let hasPublicTabs = group => visible(group) && (!group.tabs?.length || group.tabs.some(visible));
	function remap(items, selected, keep, length) {
		return Math.min(items.slice(0, selected - 1).filter(keep).length + 1, length);
	}
	function withoutPrivateTabs(item) {
		let result = { ...item };
		if(item.tabs?.some(tab => !visible(tab))) {
			result.tabs = item.tabs.filter(visible);
			if(item.selected) { result.selected = remap(item.tabs, item.selected, visible, result.tabs.length); }
		}
		if(!includeAll) { delete result._closedTabs; delete result.closedGroups; return result; }
		if(item._closedTabs) { result._closedTabs = item._closedTabs.filter(visible); }
		if(item.closedGroups) { result.closedGroups = item.closedGroups.filter(hasPublicTabs).map(withoutPrivateTabs); }
		return result;
	}
	let windows = state.windows.filter(hasPublicTabs).map(withoutPrivateTabs);
	let result = includeAll ? { ...state, windows } : { windows };
	if(state.selectedWindow) { result.selectedWindow = remap(state.windows, state.selectedWindow, hasPublicTabs, windows.length); }
	if(!includeAll) { return result; }
	if(state._closedWindows) { result._closedWindows = state._closedWindows.filter(hasPublicTabs).map(withoutPrivateTabs); }
	if(state.savedGroups) { result.savedGroups = state.savedGroups.filter(hasPublicTabs).map(withoutPrivateTabs); }
	for(let key of ["lastSessionState", "deferredInitialState"]) {
		if(state[key]?.windows) { result[key] = publicSession(state[key]); }
	}
	return result;
}

function backupOptions(path) {
	let compress = /\.jsonlz4$/i.test(path);
	let encrypt = compress && Services.prefs.getBoolPref('browser.sessionstore.encryption.available', false)
		&& Services.prefs.getBoolPref('browser.sessionstore.encryption.enabled', false);
	return { tmpPath: path + ".tmp", compress, encrypt: encrypt ? 'sessionstore' : undefined };
}

// Don't rely on other modules being loaded here, make sure this can do the backup by itself.
async function backupCurrentSession(prefixSeg = '-update.js-', timesuffix = null) {
	let tmp = ChromeUtils.importESModule(Services.vc.compare(Services.appinfo.version, "156.0a1") < 0 ? "resource:///modules/sessionstore/SessionStore.sys.mjs" : "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs");
	let window = Windows.getEnumerator('navigator:browser').getNext()

	let prefix = objName + prefixSeg;

	// We can use the initTime as a seed/identifier to make sure every file has a unique name.
	// This is the same suffix syntax as the automated backups created by Firefox upgrades, except it uses a buildID instead
	// (which we don't have for the add-on, hence initTime instead).
	let filename = prefix + (timesuffix ?? AddonData.initTime);

	// This is the folder where the automated backups created by Firefox upgrades are saved.
	let profileDir = window.PathUtils?.profileDir ?? await window.PathUtils?.getProfileDir();
	let backupsDir = window.PathUtils.join(profileDir, "sessionstore-backups");
	let filepath = window.PathUtils.join(backupsDir, filename);

	let saveState = publicSession(tmp.SessionStore.getCurrentState());
	if(!saveState.windows.length) { return; }
	await window.IOUtils.writeJSON(filepath + '.jsonlz4', saveState, backupOptions(filepath + '.jsonlz4'));

	// Don't keep backups indefinitely, follow the same rules as Firefox does, keep a limited number and rotate them out.
	let existingBackups = [];
	for(let file of await window.IOUtils.getChildren(backupsDir)) {
		// a copy of the current session, for crash-protection
		if(window.PathUtils.filename(file).startsWith(prefix)) {
			let val = window.PathUtils.filename(file).substr(prefix.length);
			if(/^(?:\d{13,14}|\d{8}-\d{6})\.json(?:lz4)?$/.test(val)) { existingBackups.push(val); }
		}
	}

	let max = Services.prefs.getIntPref('browser.sessionstore.upgradeBackup.maxUpgradeBackups');
	if(existingBackups.length > max) {
		// keep the most recently created files
		existingBackups.sort((a, b) => parseInt(b.replace('-', '')) - parseInt(a.replace('-', '')));
		for(let seed of existingBackups.splice(max)) {
			await window.IOUtils.remove(window.PathUtils.join(backupsDir, prefix + seed));
		}
	}
}

function onInstall(aData) {
}

async function onStartup(aData) {
	// If this is the first startup after installing or updating the add-on, make a backup of the session, just in case.
	if (STARTED == ADDON_INSTALL || STARTED == ADDON_UPGRADE || STARTED == ADDON_DOWNGRADE) {
		// Don't block add-on startup if it fails to create the backup for some reason.
		try { await backupCurrentSession(); }
		catch (ex) { Cu.reportError(ex); }
	}
	if(UNLOADED) { return; }

	Modules.load('Utils');
	Modules.load('Storage');
	Modules.load('nativePrefs');
	Modules.load('compatibilityFix/sandboxFixes');
	Modules.load('keysets');

	// Scrollbar CSS code needs to be loaded as an AGENT sheet, otherwise it won't apply to scrollbars in non-xul documents.
	Styles.load('scrollbars', 'scrollbars', false, 'agent');

	// Apply the add-on to every window opened and to be opened
	// An existing startup window may still be blank/untyped; callOnLoad must run before the browser type check.
	Windows.callOnAll(window => {
		if(window.document.documentElement.getAttribute('windowtype') == 'navigator:browser') { startAddon(window); }
	});
	Windows.register(startAddon, 'domwindowopened', 'navigator:browser');

	SSSEobs();
	Services.prefs.addObserver("extensions." + objPathString + ".SessionSnapshotEnable", SSSEobs);
	Services.prefs.addObserver("extensions." + objPathString + ".SessionSnapshotInterval", SSSIobs);
	
	AddonManager.getAddonByID(aData.id).then(addon => {
		Services.prefs.getBoolPref("extensions." + objPathString + ".hide_warning", false) ?
			addon.__AddonInternal__.signedState = AddonManager.SIGNEDSTATE_NOT_REQUIRED
			: addon.__AddonInternal__.signedState = AddonManager.SIGNEDSTATE_MISSING;
	}).catch(e => { Cu.reportError(e); });
}

branch = Services.prefs.getBranch("extensions" + objPathString);

function onShutdown() {
	// remove the add-on from all windows
	Windows.callOnAll(stopAddon, null, null, true);

	Styles.unload('scrollbars');

	Modules.unload('keysets');
	Modules.unload('compatibilityFix/sandboxFixes');
	Modules.unload('nativePrefs');
	Modules.unload('Storage');
	Modules.unload('Utils');

	this.SSSTimer?.cancel();
	delete this.SSSTimer;
	Services.prefs.removeObserver("extensions." + objPathString + ".SessionSnapshotEnable", SSSEobs);
	Services.prefs.removeObserver("extensions." + objPathString + ".SessionSnapshotInterval", SSSIobs);
}

async function SSSCallback(){
	let date = new Date();
	let y = date.getFullYear();
	let m = (date.getMonth() +1); if(m < 10) { m = "0"+m; }
	let d = date.getDate(); if(d < 10) { d = "0"+d; }
	let h = date.getHours(); if(h < 10) { h = "0"+h; }
	let mm = date.getMinutes(); if(mm < 10) { mm = "0"+mm; }
	let s = date.getSeconds(); if(s < 10) { s = "0"+s; }
	let dateStr = ""+y+m+d+"-"+h+mm+s;
	try { await backupCurrentSession('-SSS-', dateStr); }
	catch (ex) { Cu.reportError(ex); }
}

SSSEobs = (() => {
	if(Services.prefs.getBoolPref("extensions." + objPathString + ".SessionSnapshotEnable")){
		this.SSSTimer?.cancel();
		delete this.SSSTimer;
		this.SSSTimer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
		this.SSSTimer.initWithCallback(SSSCallback, Services.prefs.getIntPref("extensions." + objPathString + ".SessionSnapshotInterval") * 60000, Ci.nsITimer.TYPE_REPEATING_SLACK);
	} else
		this.SSSTimer?.cancel();
}).bind(this);

SSSIobs = ((subject, topic, data) => {
	if(Services.prefs.getBoolPref("extensions." + objPathString + ".SessionSnapshotEnable")){
		this.SSSTimer?.cancel();
		this.SSSTimer.initWithCallback(SSSCallback, Services.prefs.getIntPref(data) * 60000, Ci.nsITimer.TYPE_REPEATING_SLACK);
	} else
		this.SSSTimer?.cancel();
}).bind(this);
