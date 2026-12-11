/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

// VERSION 2.7.11

// This will be the GroupDrag object created when a group is dragged or resized.
this.DraggingGroup = null;

// Called to create a Drag in response to a <GroupItem> draggable "start" event.
// Parameters:
//   item - The <Item> being dragged
//   e - The DOM event that kicks off the drag
//   resizing - whether the groupitem is being resized rather than repositioned
//   callback - a method that will be called when the drag operation ends
this.GroupDrag = function(item, e, resizing, callback) {
	if(DraggingGroup?.external || DraggingGroup?.dragBounds) { DraggingGroup.end(); }
	GroupDrag.clearExternal();
	DraggingGroup = this;
	this.item = item;
	this.container = item.container;
	this.callback = callback;
	this.started = false;
	this.native = !!e?.dataTransfer;

	// Grid mode already uses native DnD; classic mode keeps its mouse drag and relays it between windows.
	if(this.native) {
		// A native tab node survives the cross-window drag boundary; a sandbox GroupItem does not.
		e.dataTransfer.mozSetDataAt(GroupDrag.TYPE, item.children[0]?.tab ?? item.container, 0);
		e.dataTransfer.effectAllowed = "move";
		this.item.isDragging = true;
		this.start();
		this.toggleDropListeners(true);
		return;
	}

	Listeners.add(gWindow, 'mousemove', this);
	Listeners.add(gWindow, 'mouseup', this);

	this.startBounds = this.item.getBounds();
	if(e) {
		this.startMouse = new Point(e.clientX, e.clientY);
		// Take ownership at mousedown so the native resizer cannot resume after Escape.
		e.preventDefault();
		if(!resizing && this.item.isAFauxItem) {
			this.item.setBounds(new Rect(this.startMouse.y, this.startMouse.x, 0, 0));
		}
	}

	if(resizing) {
		this.container.setCapture?.(false);
		this.resizeCorner = this.startMouse.x < this.startBounds.center().x ? 'topright' : 'topleft';
		this.item.isResizing = true;
		this.start();
	}
};

this.GroupDrag.TYPE = "application/x-tabgroups-group";

this.GroupDrag.clearExternal = function() {
	for(let preview of document.querySelectorAll('.external-group-preview')) { preview.remove(); }
	document.body.classList.remove('DraggingGroup', 'ReceivingGroup');
};

// Create the receiver in its own TabView sandbox so identity checks stay valid across windows.
this.GroupDrag.receive = function(item, offsetX, offsetY) {
	if(DraggingGroup?.external) { DraggingGroup.end(); }
	GroupDrag.clearExternal();
	DraggingGroup = Object.create(GroupDrag.prototype);
	Object.assign(DraggingGroup, { item, offsetX, offsetY, dropTarget: null, external: true });
	if(UI.classic) { DraggingGroup.previewBounds = new Rect(item.getBounds({ classic: true })); DraggingGroup.safeWindowBounds = GroupItems.getSafeWindowBounds(); }
	DraggingGroup.preview = document.createElement('div');
	DraggingGroup.preview.className = 'external-group-preview';
	document.body.appendChild(DraggingGroup.preview);
	document.body.classList.add('DraggingGroup', 'ReceivingGroup');
};

this.GroupDrag.handleEvent = function(e) {
	let isGroupDrag = false;
	try { isGroupDrag = e.dataTransfer?.mozTypesAt(0).contains(GroupDrag.TYPE); } catch(ex) {}
	switch(e.type) {
		case 'dragenter': {
			let group;
			try {
				if(!isGroupDrag) { if(DraggingGroup?.external) { DraggingGroup.end(); } return; }
				group = e.dataTransfer.mozGetDataAt(GroupDrag.TYPE, 0);
				group = group?._tabViewTabItem?.parent ?? group?._item ?? group?.groupItem;
			} catch(ex) { return; }
			let sourceWindow = group?.children[0]?.tab?.documentGlobal ?? group?.container.ownerDocument.defaultView.parent;
			if(!group?.isAGroupItem || !sourceWindow || sourceWindow == gWindow
			|| PrivateBrowsing.isPrivate(sourceWindow) != PrivateBrowsing.isPrivate(gWindow)) { return; }
			// Native dragexit is unreliable between windows, so only the current receiver keeps a preview.
			for(let frame of sourceWindow.tabGroups.TabView._window.tabGroups.DraggingGroup?.dropWindows || sourceWindow.tabGroups.TabView._window.tabGroups.DraggingGroupSelector?.dropWindows || []) { if(frame != window && frame.tabGroups.DraggingGroup?.external) { frame.tabGroups.DraggingGroup.end(); } }
			if(DraggingGroup) {
				if(!DraggingGroup.external) { return; }
				if(DraggingGroup.item == group) { e.preventDefault(); return; }
				DraggingGroup.end();
			}
			GroupDrag.receive(group);
			// no break; accepting dragenter also makes the window a valid drop target
		}
		case 'dragover':
			if(isGroupDrag && DraggingGroup?.external) { DraggingGroup.receiveMove(e); e.dataTransfer.dropEffect = "move"; e.preventDefault(); }
			else if(isGroupDrag && DraggingGroup?.native && !UI.grid) { DraggingGroup.drag(e); e.dataTransfer.dropEffect = "move"; e.preventDefault(); }
			break;

		case 'drop':
			if(isGroupDrag && DraggingGroup?.external) {
				e.preventDefault();
				DraggingGroup.receiveDrop();
			}
			else if(DraggingGroup?.external) { DraggingGroup.end(); }
			break;

		case 'dragexit':
			if(e.target != e.currentTarget) { return; }
			// no break; leaving the TabView document clears stale external state
		case 'dragend':
			if(DraggingGroup?.external) { DraggingGroup.end(); }
			break;
	}
};

this.GroupDrag.prototype = {
	minDragDistance: 3,

	check: function() {
		return DraggingGroup == this;
	},

	toggleDropListeners: function(add) {
		if(add) {
			this.dropWindows = [];
			let ctypes, getAncestor;
			if(!this.native && Services.appinfo.OS == 'WINNT') {
				try {
					({ ctypes } = ChromeUtils.importESModule("resource://gre/modules/ctypes.sys.mjs"));
					this.user32 = ctypes.open("user32.dll");
					let POINT = ctypes.StructType("POINT", [{ x: ctypes.long }, { y: ctypes.long }]);
					let getCursorPos = this.user32.declare("GetCursorPos", ctypes.winapi_abi, ctypes.int, POINT.ptr);
					let windowFromPoint = this.user32.declare("WindowFromPoint", ctypes.winapi_abi, ctypes.voidptr_t, POINT);
					getAncestor = this.user32.declare("GetAncestor", ctypes.winapi_abi, ctypes.voidptr_t, ctypes.voidptr_t, ctypes.unsigned_int);
					this.dropWindowHandles = new Map();
					// Win32 cursor coordinates avoid CSS/DPI conversion and identify the real top window, including other applications.
					this.windowAtCursor = () => { let point = POINT(); return getCursorPos(point.address()) && getAncestor(windowFromPoint(point), 2).toString(); };
				} catch(ex) { Cu.reportError(ex); }
			}
			if(this.native) { Listeners.add(window, 'dragover', GroupDrag.handleEvent, true); }
			for(let browserWindow of Services.wm.getEnumerator('navigator:browser')) {
				let frame = browserWindow.tabGroups?.TabView?._window;
				if(frame && browserWindow != gWindow && browserWindow.tabGroups.TabView.isVisible()
				&& PrivateBrowsing.isPrivate(browserWindow) == PrivateBrowsing.isPrivate(gWindow)) {
					this.dropWindows.push(frame);
					if(this.dropWindowHandles) {
						try { this.dropWindowHandles.set(frame, getAncestor(ctypes.voidptr_t(ctypes.UInt64(browserWindow.docShell.treeOwner.QueryInterface(Ci.nsIInterfaceRequestor).getInterface(Ci.nsIBaseWindow).nativeHandle)), 2).toString()); }
						catch(ex) { Cu.reportError(ex); }
					}
					let target = frame.tabGroups;
					if(this.native) {
						target.Listeners.add(frame, 'dragenter', target.GroupDrag.handleEvent, true);
						target.Listeners.add(frame.document.documentElement, 'dragexit', target.GroupDrag.handleEvent, true);
						target.Listeners.add(frame, 'dragover', target.GroupDrag.handleEvent, true);
						for(let type of [ 'dragend', 'drop' ]) { target.Listeners.add(frame, type, target.GroupDrag.handleEvent); }
					}
					else {
						target.Listeners.add(frame, 'mousemove', this, true);
						target.Listeners.add(frame, 'mouseup', this, true);
					}
				}
			}
			return;
		}
		if(this.native) { Listeners.remove(window, 'dragover', GroupDrag.handleEvent, true); }
		for(let frame of this.dropWindows || []) {
			try {
				let target = frame.tabGroups;
				if(this.native) {
					target.Listeners.remove(frame, 'dragenter', target.GroupDrag.handleEvent, true);
					target.Listeners.remove(frame.document.documentElement, 'dragexit', target.GroupDrag.handleEvent, true);
					target.Listeners.remove(frame, 'dragover', target.GroupDrag.handleEvent, true);
					for(let type of [ 'dragend', 'drop' ]) { target.Listeners.remove(frame, type, target.GroupDrag.handleEvent); }
				}
				else {
					target.Listeners.remove(frame, 'mousemove', this, true);
					target.Listeners.remove(frame, 'mouseup', this, true);
				}
				if(target.DraggingGroup?.external) { target.DraggingGroup.end(); }
			} catch(ex) {
				// A destination window may close before the source drag ends.
			}
		}
		this.windowAtCursor = null;
		this.dropWindowHandles = null;
		try { this.user32?.close(); } catch(ex) {}
		this.user32 = null;
		this.dropWindows = null;
		this.dropFrame = null;
	},

	// Mouse capture varies by platform, so source and destination events are matched in screen space.
	relayToWindow: function(e) {
		let frame = e.screenX < gWindow.screenX || e.screenX >= gWindow.screenX + gWindow.outerWidth
		|| e.screenY < gWindow.screenY || e.screenY >= gWindow.screenY + gWindow.outerHeight
			? (this.dropWindows || []).find(frame => e.screenX >= frame.mozInnerScreenX && e.screenX < frame.mozInnerScreenX + frame.innerWidth
				&& e.screenY >= frame.mozInnerScreenY && e.screenY < frame.mozInnerScreenY + frame.innerHeight) : null;
		// Do not fall through a window covering the destination TabView.
		if(frame && this.dropWindowHandles?.has(frame) && this.windowAtCursor() != this.dropWindowHandles.get(frame)) { frame = null; }
		if(this.dropFrame != frame) {
			try { this.dropFrame?.tabGroups.DraggingGroup?.end(); } catch(ex) {}
			this.dropFrame = frame;
			if(frame) {
				this.resetPreview();
				Trenches.updateGuides();
				Trenches.activateOthersTrenches(this.container, UI.getPageBounds());
				frame.tabGroups.GroupDrag.receive(this.item, this.startMouse.x - this.startBounds.left, this.startMouse.y - this.startBounds.top);
			}
		}
		if(!frame) { return false; }
		frame.tabGroups.DraggingGroup.receiveMove(e);
		return true;
	},

	start: function(isAuto) {
		if(!this.check()) { return; }

		if(UI.grid) {
			this.dropTarget = this.item;
			this.container.classList.add('dragging');

			Listeners.add(this.container, 'drop', this);
			Listeners.add(this.container, 'dragend', this);

			document.body.classList.add('DraggingGroup');
			return;
		}

		if(!this.item.isResizing) {
			// show a dragging cursor while the item is being dragged
			this.container.classList.add('dragging');
			document.body.classList.add('DraggingGroup');

			if(!this.item.isAFauxItem) {
				if(!isAuto) {
					UI.setActive(this.item);
				}
				this.item._unfreezeItemSize(true);
			}

			this.started = true;
			if(!isAuto && !this.item.isAFauxItem) { this.toggleDropListeners(true); }
		}
		else {
			this.container.classList.add('resizing');
		}

		this.item.isDragging = true;

		if(this.startMouse && !this.item.isAFauxItem) {
			this.dragBounds = new Map();
			Listeners.add(gWindow, 'keydown', this, true);
			Listeners.add(window, 'willhidetabview', this);
		}
		let pageBounds = UI.getPageBounds(true);
		this.safeWindowBounds = GroupItems.getSafeWindowBounds(pageBounds);

		Trenches.activateOthersTrenches(this.container, pageBounds);
	},

	handleEvent: function(e) {
		if(!this.check()) { return; }

		switch(e.type) {
			case 'willhidetabview':
				this.end();
				break;

			case 'keydown':
				if(e.key == 'Escape') {
					e.preventDefault();
					e.stopPropagation();
					this.end();
				}
				break;

			case 'mousemove':
				// global drag tracking
				UI.lastMoveTime = Date.now();

				let mouse = new Point(e.clientX, e.clientY);

				if(this.item.isResizing) {
					let dx = mouse.x - this.startMouse.x;
					let x = this.startBounds.width + (this.resizeCorner == 'topright' ? -dx : dx);
					let y = this.startBounds.height + mouse.y - this.startMouse.y;
					let size = GroupItems.calcValidSize({ x, y });
					let bounds = new Rect(this.startBounds.left, this.startBounds.top, size.x, size.y);
					this.constrainBounds(bounds, true);
					this.snapGetBounds();
					break;
				}

				// positioning
				if(!this.started && this.startMouse) {
					if(Math.abs(mouse.x - this.startMouse.x) > this.minDragDistance
					|| Math.abs(mouse.y - this.startMouse.y) > this.minDragDistance) {
						this.start();
					}
				}

				if(!this.relayToWindow(e)) { this.drag(e); }

				e.preventDefault();
				break;

			case 'mouseup': {
				this.relayToWindow(e);
				let receiver = this.dropFrame?.tabGroups.DraggingGroup;
				if(receiver?.receiveDrop()) { break; }
				this.stop();
				break;
			}

			case 'drop':
				this.drop(e);
				// no break; end the drag now

			// If this fires, it means no valid drop occurred, so just end the drag as if nothing happened in the first place.
			case 'dragend':
				if(this.native && !UI.grid && !this.item._uninited) { this.stop(); }
				else { this.end(); }
				break;
		}
	},

	// Only the preview moves during a gesture. The group's stored bounds and tab layout are committed on drop.
	previewGroup: function(group, rect) {
		let current = this.dragBounds.get(group) || group.bounds;
		if(rect.equals(current)) { return false; }
		if(rect.equals(group.bounds)) { this.dragBounds.delete(group); }
		else { this.dragBounds.set(group, rect); }
		group.$container.css(rect);
		if(group != this.item) { group.setTrenches(rect); }
		return true;
	},

	resetPreview: function() {
		for(let group of this.dragBounds.keys()) { this.previewGroup(group, group.bounds); }
	},

	// Release edges the pointer no longer presses and display the resulting preview. Report whether any neighbor changed.
	applyPreview: function(bounds, walls) {
		let gutter = GroupItems.defaultGutter;
		let changed = false;
		for(let [group, wall] of walls) {
			if(group == this.item) { continue; }
			let rect = new Rect(group.bounds);
			for(let [near, far, crossNear, crossFar] of [['left','right','top','bottom'], ['top','bottom','left','right']]) {
				if(bounds[crossNear] >= group.bounds[crossFar] + gutter || bounds[crossFar] <= group.bounds[crossNear] - gutter) { continue; }
				if(wall[near] > rect[near]) {
					let anchored = rect[far];
					rect[near] = Math.max(rect[near], Math.min(wall[near], bounds[far] + gutter));
					rect[far] = anchored;
				} else if(wall[far] < rect[far]) {
					rect[far] = Math.min(rect[far], Math.max(wall[far], bounds[near] - gutter));
				}
			}
			if(this.previewGroup(group, rect)) { changed = true; }
		}
		this.previewGroup(this.item, bounds);
		return changed;
	},

	// Only pointer movement can push a neighbor. A snap preview or release treats its current edges as fixed.
	constrainBounds: function(bounds, push) {
		let safeBounds = this.safeWindowBounds;
		if(this.resizeCorner) {
			let fromLeft = this.resizeCorner == 'topright';
			let width = fromLeft ? this.startBounds.right - safeBounds.left : safeBounds.right - this.startBounds.left;
			bounds.width = Math.min(bounds.width, Math.max(GroupItems.minGroupWidth, width));
			bounds.height = Math.min(bounds.height, Math.max(GroupItems.minGroupHeight, safeBounds.bottom - this.startBounds.top));
			bounds.left = fromLeft ? this.startBounds.right - bounds.width : this.startBounds.left;
			bounds.top = this.startBounds.top;
		}
		if(bounds.width <= safeBounds.width) {
			bounds.left = Math.max(safeBounds.left, Math.min(bounds.left, safeBounds.right - bounds.width));
		} else {
			bounds.left = RTL ? safeBounds.right - bounds.width : safeBounds.left;
		}
		bounds.top = Math.max(safeBounds.top, Math.min(bounds.top, safeBounds.bottom - bounds.height));
		if(!this.dragBounds) { return; }

		let walls = this.dragBounds;
		let from = walls.get(this.item) || this.item.bounds;
		let gutter = GroupItems.defaultGutter;
		// A shared edge computed as left + width can differ by a few floating-point units from the same interpolated edge.
		let precision = Number.EPSILON * 8 * Math.max(1, safeBounds.width, safeBounds.height);
		function overlapTimes(low, high, nextLow, nextHigh, wallLow, wallHigh) {
			// A saved group may already be inside the gutter. Count an inward push from its current edge.
			let clearance = Math.max(wallLow - high, low - wallHigh);
			let closingBefore = high <= wallLow + precision && nextHigh > high + precision;
			let closingAfter = low >= wallHigh - precision && nextLow < low - precision;
			wallLow -= gutter;
			wallHigh += gutter;
			let before = high <= wallLow + precision || closingBefore, after = low >= wallHigh - precision || closingAfter;
			let endsBefore = nextHigh <= wallLow + precision, endsAfter = nextLow >= wallHigh - precision;
			if(before && endsBefore || after && endsAfter) { return null; }
			let enter = before ? (wallLow - high) / (nextHigh - high) : after ? (wallHigh - low) / (nextLow - low) : -Infinity;
			let leave = endsBefore ? (wallLow - high) / (nextHigh - high) : endsAfter ? (wallHigh - low) / (nextLow - low) : Infinity;
			return { enter: before || after ? Math.max(0, enter) : enter, leave, before, clearance, closing: closingBefore || closingAfter };
		}

		// Find the first minimum-sized edge along the path, then let the unblocked axis continue from there.
		sweep: for(let pass = 0; pass < 2 && !from.equals(bounds); pass++) {
			let first = 1, wallX = null, wallY = null;
			let contacts = [];
			for(let group of GroupItems) {
				if(group == this.item || group.hidden) { continue; }
				let wall = walls.get(group) || group.bounds;
				let x = overlapTimes(from.left, from.right, bounds.left, bounds.right, wall.left, wall.right);
				if(!x) { continue; }
				let y = overlapTimes(from.top, from.bottom, bounds.top, bounds.bottom, wall.top, wall.bottom);
				if(!y) { continue; }
				// Inside an old narrow gap, allow sliding or retreat along any side that keeps the existing clearance.
				let gap = Math.max(x.clearance, y.clearance);
				if(gap >= -precision && gap < gutter - precision && (!x.closing && x.clearance >= gap - precision
				|| !y.closing && y.clearance >= gap - precision)) { continue; }
				let enter = Math.max(x.enter, y.enter);
				if(enter < 0) {
					// Allow an existing overlap to slide free without increasing its area.
					let overlap = from.intersection(wall);
					if(overlap && bounds.intersection(wall)?.area() > overlap.area()) { bounds.copy(from); break sweep; }
					continue;
				}
				let leave = Math.min(x.leave, y.leave);
				if(enter > first || enter >= leave) { continue; }
				// At an exact corner choose one face. Positive overlap on the other axis is required after entry.
				let horizontal = x.enter >= y.enter;
				let near = horizontal ? 'left' : 'top', far = horizontal ? 'right' : 'bottom';
				let size = horizontal ? 'width' : 'height';
				let forward = (horizontal ? x : y).before;
				let edge = forward ? far : near;
				let room = push ? Math.max(0, wall[size] - (horizontal ? GroupItems.minGroupWidth : GroupItems.minGroupHeight)) : 0;
				let limit = forward ? Math.max(from[edge], wall[near] - gutter + room) : Math.min(from[edge], wall[far] + gutter - room);
				let stop = room ? Math.max(enter, (limit - from[edge]) / (bounds[edge] - from[edge])) : enter;
				let hit = { group, near, far, size, edge, forward, enter, leave, stop, limit };
				if(room) { contacts.push(hit); }
				if(stop > first || stop >= leave) { continue; }
				if(stop < first) { wallX = wallY = null; }
				first = stop;
				if(horizontal) { wallX = hit; } else { wallY = hit; }
			}

			let at = (key, time) => from[key] + (bounds[key] - from[key]) * time;
			for(let hit of contacts) {
				// Stop pushing as soon as the moving group slides past this face or another contact stops its travel.
				let until = Math.min(first, hit.leave);
				if(until <= hit.enter) { continue; }
				let rect = new Rect(walls.get(hit.group) || hit.group.bounds);
				let position = (until == hit.stop ? hit.limit : at(hit.edge, until)) + (hit.forward ? gutter : -gutter);
				if(hit.forward) {
					let anchored = rect[hit.far];
					rect[hit.near] = position;
					rect[hit.far] = anchored;
				} else { rect[hit.far] = position; }
				if(walls == this.dragBounds) { walls = new Map(walls); }
				walls.set(hit.group, rect);
			}
			if(!wallX && !wallY) { break; }
			let contact = new Rect(at('left', first), at('top', first), at('width', first), at('height', first));
			for(let hit of [wallX, wallY]) {
				if(!hit) { continue; }
				if(hit.forward) {
					if(this.item.isResizing) { contact[hit.far] = hit.limit; }
					else { contact[hit.near] = hit.limit - contact[hit.size]; }
				} else {
					let anchored = contact[hit.far];
					contact[hit.near] = hit.limit;
					if(this.item.isResizing) { contact[hit.far] = anchored; }
				}
				bounds[hit.near] = contact[hit.near];
				bounds[hit.size] = contact[hit.size];
			}
			from = contact;
		}
		if(push && this.applyPreview(bounds, walls)) { Trenches.activateOthersTrenches(this.container, UI.getPageBounds()); }
	},

	// Adjusts the given bounds according to the currently active trenches. Used by <Drag.snap>
	// Parameters:
	//   bounds             - (<Rect>) bounds
	//   stationaryCorner   - which corner is stationary? by default, the top left in LTR mode, and top right in RTL mode.
	//                        "topleft", "bottomleft", "topright", "bottomright"
	//   assumeConstantSize - (boolean) whether the bounds' dimensions are sacred or not.
	snapBounds: function(bounds, stationaryCorner, assumeConstantSize) {
		if(!stationaryCorner) {
			stationaryCorner = this.resizeCorner || (RTL ? 'topright' : 'topleft');
		}
		let original = new Rect(bounds);
		let newRect;
		let snappedTrenches = new Map();

		// OH SNAP!

		// if we aren't holding down the meta key or have trenches disabled...
		if(!Keys.meta && !Trenches.disabled) {
			newRect = Trenches.snap(bounds, stationaryCorner, assumeConstantSize, this.resizeCorner && this.startBounds);
			// might be false if no changes were made
			if(newRect) {
				if(newRect.snappedTrenches) {
					snappedTrenches = newRect.snappedTrenches;
				}
				bounds = newRect;
			}
		}

		// make sure the bounds are in the window.
		newRect = this.snapToEdge(bounds, stationaryCorner, assumeConstantSize, original);
		if(newRect) {
			bounds = newRect;
			for(let [ edge, trench ] of newRect.snappedTrenches) {
				snappedTrenches.set(edge, trench);
			}
		}

		let safeBounds = this.safeWindowBounds;
		while(true) {
			if(!this.item.isAFauxItem) {
				let right = bounds.right;
				let bottom = bounds.bottom;
				let validSize = GroupItems.calcValidSize(bounds.size());
				bounds.width = validSize.x;
				bounds.height = validSize.y;
				if(!assumeConstantSize && stationaryCorner.indexOf('right') > -1) { bounds.left = right - bounds.width; }
				if(!assumeConstantSize && stationaryCorner.indexOf('bottom') > -1) { bounds.top = bottom - bounds.height; }
			}

			this.constrainBounds(bounds);

			let invalid = [];
			for(let [ edge, trench ] of snappedTrenches) {
				let position = typeof(trench) == 'object' ? trench.position : safeBounds[edge];
				if(bounds[edge] != position) { snappedTrenches.delete(edge); continue; }
				let range = edge == 'left' || edge == 'right' ? bounds.yRange : bounds.xRange;
				if(typeof(trench) == 'object' && !trench.activeRange.overlaps(range)) { snappedTrenches.delete(edge); invalid.push(edge); }
			}
			if(!invalid.length) { break; }
			if(invalid.some(edge => edge == 'left' || edge == 'right')) {
				snappedTrenches.delete('left');
				snappedTrenches.delete('right');
				bounds.left = original.left;
				bounds.width = original.width;
			}
			if(invalid.some(edge => edge == 'top' || edge == 'bottom')) {
				snappedTrenches.delete('top');
				snappedTrenches.delete('bottom');
				bounds.top = original.top;
				bounds.height = original.height;
			}
		}

		Trenches.updateGuides(snappedTrenches);

		return snappedTrenches.size || !bounds.equals(original) ? bounds : false;
	},

	// Called when a drag or mousemove occurs. Set the bounds based on the mouse move first, then call snap and it will adjust the item's bounds if appropriate.
	// Parameters:
	//   stationaryCorner   - which corner is stationary? by default, the top left in LTR mode, and top right in RTL mode.
	//                        "topleft", "bottomleft", "topright", "bottomright"
	//   assumeConstantSize - (boolean) whether the bounds' dimensions are sacred or not.
	snap: function(stationaryCorner, assumeConstantSize) {
		if(!this.check()) { return; }

		let bounds = this.snapGetBounds(stationaryCorner, assumeConstantSize);
		if(bounds) {
			this.item.setBounds(bounds, true);
			return true;
		}
		return false;
	},

	// Select the trenches to snap the item to and returns a bounds object of the target dimensions.
	// Also triggers the display of trenches that it snapped to.
	// Parameters: same as above for snap.
	snapGetBounds: function(stationaryCorner, assumeConstantSize) {
		let bounds = this.item.getBounds();
		return this.snapBounds(bounds, stationaryCorner, assumeConstantSize);
	},

	// Returns a version of the bounds snapped to the edge if it is close enough. If not, returns false.
	// If <Keys.meta> is true, this function will simply enforce the window edges.
	// Parameters:
	//   rect - (<Rect>) current bounds of the object
	//   stationaryCorner   - which corner is stationary? by default, the top left in LTR mode, and top right in RTL mode.
	//                        "topleft", "bottomleft", "topright", "bottomright"
	//   assumeConstantSize - (boolean) whether the rect's dimensions are sacred or not
	snapToEdge: function(rect, stationaryCorner, assumeConstantSize, pointerBounds) {
		let safeBounds = this.safeWindowBounds;
		let snapRadius = (Keys.meta ? 0 : Trenches.defaultRadius);
		let candidates = new Map();
		for(let edge of [ 'left', 'right', 'top', 'bottom' ]) {
			let position = safeBounds[edge];
			let inset = edge == 'left' || edge == 'top' ? rect[edge] - position : position - rect[edge];
			if(inset >= snapRadius) { continue; }
			if(this.resizeCorner && !Trenches.inResizeDirection(this.startBounds[edge], pointerBounds[edge], position)) { continue; }
			candidates.set(edge, { edge, position, distance: Math.abs(inset), trench: 'edge' });
		}
		return Trenches._applySnapCandidates(rect, candidates, stationaryCorner, assumeConstantSize);
	},

	getStationaryCorner: function(coords, box) {
		let stationaryCorner = "";
		if(coords.y == box.top) {
			stationaryCorner += "top";
		} else {
			stationaryCorner += "bottom";
		}
		if(coords.x == box.left) {
			stationaryCorner += "left";
		} else {
			stationaryCorner += "right";
		}
		return stationaryCorner;
	},

	// Called in response to an <Item> draggable "drag" event.
	drag: function(e) {
		if(!this.started) { return; }

		let stationaryCorner = "";

		// Faux-items can be resized beyond their boundaries.
		if(this.item.isAFauxItem) {
			let box = new Rect();
			box.left = Math.min(this.startMouse.x, e.clientX);
			box.right = Math.max(this.startMouse.x, e.clientX);
			box.top = Math.min(this.startMouse.y, e.clientY);
			box.bottom = Math.max(this.startMouse.y, e.clientY);
			this.item.setBounds(box);

			this.container.classList.toggle("activeGroupItem", box.width > GroupItems.minGroupWidth && box.height > GroupItems.minGroupHeight);
		}
		else {
			let mouse = new Point(e.clientX, e.clientY);
			let box = this.item.getBounds();
			box.left = this.startBounds.left + (mouse.x - this.startMouse.x);
			box.top = this.startBounds.top + (mouse.y - this.startMouse.y);
			this.constrainBounds(box, true);
		}

		this.snapGetBounds(stationaryCorner, true);
	},

	// Called in response to an <Item> draggable "stop" event.
	stop: function() {
		if(!this.check()) { return; }

		if(!this.item.isResizing && !this.started) {
			this.end();
			return;
		}
		let pageBounds = UI.getPageBounds(true);
		this.safeWindowBounds = GroupItems.getSafeWindowBounds(pageBounds);
		Trenches.activateOthersTrenches(this.container, pageBounds);

		// We only snap the groups to a trench when it's finished dragging.
		let changedGroups;
		if(this.dragBounds) {
			let bounds = this.snapGetBounds(null, !this.item.isResizing);
			if(bounds) { this.applyPreview(bounds, this.dragBounds); }
			changedGroups = [...this.dragBounds.keys()];
			for(let [group, rect] of this.dragBounds) {
				if(group == this.item && this.item.isResizing) { group.userSize = rect.size(); }
				else if(group != this.item && group.userSize) {
					if(rect.width != group.bounds.width) { group.userSize.x = rect.width; }
					if(rect.height != group.bounds.height) { group.userSize.y = rect.height; }
				}
				group.applyBounds(rect, true);
			}
			this.dragBounds.clear();
		} else if(this.item.isAFauxItem) {
			let box = this.item.getBounds();
			this.snap(this.getStationaryCorner(this.startMouse, box));
		} else { this.snap(null, true); }

		this.end();
		// Programmatic resnap and faux-group creation have no manual start to record.
		if(changedGroups?.length) { UI._updateClassicLayout(true, undefined, changedGroups); UI._resize(true); }
	},

	clearDropTarget: function() {
		if(!this.dropTarget) { return; }
		this.dropTarget.container.classList.remove('dragOver');
		Listeners.remove(this.dropTarget.container, 'drop', this);
		this.dropTarget = null;
	},

	receiveMove: function(e) {
		let node = document.elementFromPoint(e.screenX - window.mozInnerScreenX, e.screenY - window.mozInnerScreenY);
		let target = node?.closest?.('.groupItem')?._item ?? node?.closest?.('.groupSelector')?.groupItem;
		e.preventDefault();
		UI.lastMoveTime = Date.now();
		if(UI.classic || target != this.dropTarget || !this.previewBounds) { this.showPreview(e, target); }
		if(target) { this._setDropTarget(target); } else { this.clearDropTarget(); }
	},

	receiveDrop: function() {
		let sourceWindow = this.item.children[0]?.tab?.documentGlobal ?? this.item.container.ownerDocument.defaultView.parent;
		// Hide feedback immediately, but keep receiver state intact until adoption finishes.
		this.preview.hidden = true;
		document.body.classList.remove('ReceivingGroup');
		this.dropTarget?.container.classList.remove('dragOver');
		let moved;
		try { moved = ItemMove.moveGroup(this.item, this.dropTarget, this.previewBounds); }
		finally {
			this.end();
			if(moved !== false && sourceWindow && !sourceWindow.closed) {
				let source = sourceWindow.tabGroups.TabView._window.tabGroups;
				source.DraggingGroup?.end();
				source.DraggingGroupSelector?.end();
			}
			// A missed dragexit may leave an older destination receiver alive; completion clears every preview now.
			for(let browserWindow of Services.wm.getEnumerator('navigator:browser')) { let drag = browserWindow.tabGroups?.TabView?._window?.tabGroups?.DraggingGroup; if(drag?.external) { drag.end(); } }
		}
		return moved;
	},

	showPreview: function(e, target) {
		let bounds = UI.classic ? this.previewBounds : UI.single ? iQ(target?.selector ?? UI.singleNewGroupBtn).bounds() : target ? target.getBounds({ real: true }) : iQ(UI.gridNewGroupBtn).bounds();
		if(UI.classic) {
			bounds.left = e.screenX - window.mozInnerScreenX - (this.offsetX ?? bounds.width / 2);
			bounds.top = e.screenY - window.mozInnerScreenY - (this.offsetY ?? bounds.height / 2);
			bounds.left = Math.max(this.safeWindowBounds.left, Math.min(bounds.left, this.safeWindowBounds.right - bounds.width));
			bounds.top = Math.max(this.safeWindowBounds.top, Math.min(bounds.top, this.safeWindowBounds.bottom - bounds.height));
		}
		this.previewBounds = bounds;
		iQ(this.preview).css(bounds);
	},

	canDrop: function(e, dropTarget) {
		e.preventDefault();
		if(this.external || this.native && !UI.grid) { return; }

		// global drag tracking
		UI.lastMoveTime = Date.now();
		this._setDropTarget(dropTarget);
	},

	_setDropTarget: function(dropTarget) {
		if(this.dropTarget != dropTarget) {
			this.clearDropTarget();

			this.dropTarget = dropTarget;
			this.dropTarget.container.classList.add('dragOver');
			if(!this.external) { Listeners.add(this.dropTarget.container, 'drop', this); }
		}
	},

	drop: function(e) {
		if(!this.check()) { return; }
		// A local classic drag moves freely; only another window may accept it as a drop.
		if(this.native && !UI.grid) { return; }

		// No-op, shouldn't happen though.
		if(!this.dropTarget) { return; }

		// Don't need to do anything.
		if(this.dropTarget == this.item) {
			this.end();
			return;
		}

		// Move the dragged group to the slot and shift everything in between
		// There's no need to recalc the grid dimensions, they should
		// stay the same, only the groups that change row change size

		let groups = GroupItems.sortBySlot();
		let itemBounds = this.item._gridBounds;
		let itemRow = this.item.row;
		let carry = null;

		// Start at the end of the groups and work your way up
		let direction = -1;
		let i = groups.length - 1;

		// Unless you're dragging upwards, then work your way down
		if(this.item.slot > this.dropTarget.slot) {
			direction = 1;
			i = 0;
		}

		while(i < groups.length && i >= 0) {
			let nextElement = groups[i];

			// If the element is the drop target, start the carry
			if(nextElement === this.dropTarget) {
				carry = this.item;
			}

			// If we're carrying a group, swap the group with the next one
			if(carry !== null) {
				let elem = nextElement;
				nextElement = carry;
				carry = elem;

				// Store the bounds and row in case we need to change the next element
				let lastBounds = carry._gridBounds;
				let lastRow = carry.row;

				// If the carry is the item we're dragging, end the carry and
				// set the bounds the item originally had
				if(carry === this.item) {
					carry = null;
					lastBounds = itemBounds;
					lastRow = itemRow;
				}

				// Rearrange if this element changed row
				if(lastRow != nextElement.row) {
					nextElement._gridBounds = lastBounds;
					nextElement.row = lastRow;
					nextElement.arrange();
				}
			}

			// Set the slot and save
			nextElement.slot = i + 1;
			nextElement.save();
			i += direction;
		}

		this.end();
	},

	end: function() {
		if(this.external) {
			this.clearDropTarget();
			GroupDrag.clearExternal();
			if(DraggingGroup == this) { DraggingGroup = null; }
			return;
		}
		if(this.dragBounds) {
			this.resetPreview();
			Listeners.remove(gWindow, 'keydown', this, true);
			Listeners.remove(window, 'willhidetabview', this);
			if(this.item.isResizing) { this.container.releaseCapture?.(); }
		}
		if(this.dropWindows) { this.toggleDropListeners(false); }
		if(this.native) {
			this.clearDropTarget();
			Listeners.remove(this.container, 'dragend', this);
		}
		else {
			Listeners.remove(gWindow, 'mousemove', this);
			Listeners.remove(gWindow, 'mouseup', this);
		}
		this.container.classList.remove('dragging', 'resizing');
		this.item.isResizing = false;
		this.item.isDragging = false;
		Trenches.disactivate();
		document.body.classList.remove('DraggingGroup');

		DraggingGroup = null;
		if(this.callback) {
			this.callback();
		}
	}
};

// This will be the GroupSelectorDrag object created when a group selector is dragged.
this.DraggingGroupSelector = null;

this.GroupSelectorDrag = function(e, item) {
	DraggingGroupSelector = this;
	this.item = item;
	this.sorted = GroupItems.sortBySlot();
	this.i = this.sorted.indexOf(this.item.groupItem);
	this.started = false;

	// Carry a native tab node across windows; the private type keeps other drop targets out.
	e.dataTransfer.mozSetDataAt(GroupDrag.TYPE, item.groupItem.children[0]?.tab ?? item, 0);
	this.native = true;
	GroupDrag.prototype.toggleDropListeners.call(this, true);

	this.item.groupItem.isDragging = true;
	Listeners.add(this.item, 'dragend', this);

	// Hide async so that the translucent image that follows the cursor actually shows something.
	this.delayedStart = aSync(() => { this.finishDragStart(); });
};

this.GroupSelectorDrag.prototype = {
	delayedStart: null,

	check: function() {
		return DraggingGroupSelector == this;
	},

	handleEvent: function(e) {
		if(!this.check()) { return; }

		switch(e.type) {
			case 'drop':
				this.drop(e);
				// no break; end the drag now

			// If this fires, it means no valid drop occurred, so just end the drag as if nothing happened in the first place.
			case 'dragend':
				this.end();
				break;
		}
	},

	finishDragStart: function() {
		if(!this.check()) { return; }

		// In single mode we're just dragging the group selector item, not the actual group.
		if(this.delayedStart) {
			this.delayedStart.cancel();
			this.delayedStart = null;
		}
		this.item.hidden = true;

		Listeners.add(UI.groupSelector, 'drop', this);

		let si = this.i +1;
		if(si < this.sorted.length) {
			this.dropHere(this.sorted[si].selector);
		}

		// force a flush before animating the transitions, so that it seems like this first space appears immediately
		if(this.dropTarget) {
			this.dropTarget.clientTop;
		}

		document.body.classList.add('DraggingGroupSelector');
	},

	canDrop: function(e) {
		e.preventDefault();

		if(this.delayedStart) {
			this.delayedStart.cancel();
			this.finishDragStart();
		}

		// global drag tracking
		UI.lastMoveTime = Date.now();
	},

	dropHere: function(dropTarget) {
		// This shouldn't happen, but still better make sure.
		if(dropTarget == this.item) { return; }

		// If we're hovering over a group that's already shifted, it can only shift to the other side.
		if(dropTarget && this.dropTarget == dropTarget) {
			if(dropTarget.classList.contains('space-before')) {
				dropTarget.classList.remove('space-before');
				dropTarget.classList.add('space-after');
			} else {
				dropTarget.classList.add('space-before');
				dropTarget.classList.remove('space-after');
			}
			return;
		}

		if(this.dropTarget != dropTarget) {
			let si = -1;
			if(this.dropTarget) {
				this.dropTarget.classList.remove('space-before');
				this.dropTarget.classList.remove('space-after');
				si = this.sorted.indexOf(this.dropTarget.groupItem);
			}

			// When dragging over another selector, we need to make sure the behavior is predictable
			if(dropTarget) {
				let ti = this.sorted.indexOf(dropTarget.groupItem);
				if(si > -1 && si < ti) {
					ti++;
					if(ti == this.i) {
						ti++;
					}
					if(ti < this.sorted.length) {
						dropTarget = this.sorted[ti].selector;
					} else {
						dropTarget = null;
					}
				}
			}

			this.dropTarget = dropTarget;
			if(dropTarget) {
				dropTarget.classList.add('space-before');
			}
		}
	},

	drop: function() {
		let slot, changedGroups = [ this.item.groupItem ];
		let dropTarget = this.dropTarget;
		if(dropTarget) {
			if(dropTarget.classList.contains('space-after')) {
				let ti = this.sorted.indexOf(dropTarget.groupItem) +1;
				if(ti == this.i) {
					ti++;
				}
				if(ti < this.sorted.length) {
					dropTarget = this.sorted[ti].selector;
				} else {
					dropTarget = null;
				}
			}

			// We could not have a dropTarget anymore if we're moving to the last slot.
			if(dropTarget) {
				slot = dropTarget.groupItem.slot;

				// make sure the relative order of the groups remains unchanged, we don't want doubled slots
				for(let group of GroupItems) {
					if(group != this.item.groupItem && group.slot >= slot) {
						group.slot++;
						changedGroups.push(group);
					}
				}
			}
		}

		// default moving to the last slot on every valid drop.
		if(!slot) {
			slot = GroupItems.nextSlot();
		}

		this.item.groupItem.slot = slot;
		Storage.saveGroupItems(gWindow, changedGroups.map(group => group.getStorageData()));
	},

	end: function() {
		if(this.dropWindows) { GroupDrag.prototype.toggleDropListeners.call(this, false); }
		if(this.dropTarget) {
			this.dropTarget.classList.remove('space-before');
			this.dropTarget.classList.remove('space-after');
		}

		this.item.hidden = false;
		this.item.groupItem.isDragging = false;
		Listeners.remove(this.item, 'dragend', this);
		Listeners.remove(UI.groupSelector, 'drop', this);
		document.body.classList.remove('DraggingGroupSelector');

		DraggingGroupSelector = null;
	}
};

// This will be the TabDrag object created when a tab is dragged.
this.DraggingTab = null;

this.TabDrag = function(e, tabItem) {
	if(DraggingGroup?.external) { DraggingGroup.end(); }
	if(DraggingTab) { DraggingTab.end(); }
	DraggingTab = this;
	this.item = tabItem;
	if(!TabItems.selectedItems.has(tabItem)) { TabItems.clearSelection(); TabItems._selectionAnchor = tabItem; }
	// A split tile carries its partner even without multiselect.
	this.items = (TabItems.selectedItems.has(tabItem) ? Array.from(TabItems.selectedItems) : [ tabItem, TabItems.getSplitSibling(tabItem.tab)?._tabViewTabItem ].filter(Boolean)).sort((a, b) => (a.tab.index ?? a.tab._tPos) - (b.tab.index ?? b.tab._tPos));
	this.tabs = this.items.map(item => item.tab);
	this.draggedTab = tabItem.tab;
	this.container = tabItem.container;
	// Privileged drag data keeps the actual tab nodes available to another browser window.
	e.dataTransfer.mozSetDataAt(TabDrag.TYPE, this.draggedTab, 0);
	let index = 1;
	for(let tab of this.tabs) { if(tab != this.draggedTab) { e.dataTransfer.mozSetDataAt(TabDrag.TYPE, tab, index++); } }
	e.dataTransfer.setData("text/plain", "tabview-tab");

	this.updateTarget(tabItem.parent);
	if(this.dropTarget.expanded) {
		Listeners.add(this.dropTarget.expanded.shield, 'dragenter', this);
	}
	Listeners.add(this.container, 'dragend', this);

	// Hide async so that the translucent image that follows the cursor actually shows something.
	this.delayedStart = aSync(() => { this.finishDragStart(); });
};

this.TabDrag.TYPE = "application/x-tabgroups-tab";

this.TabDrag.handleEvent = function(e) {
	switch(e.type) {
		case 'dragenter':
			if(!e.dataTransfer.mozTypesAt(0).contains(TabDrag.TYPE)) { return; }
			if(DraggingGroup?.external) { DraggingGroup.end(); }

			let draggedTab = e.dataTransfer.mozGetDataAt(TabDrag.TYPE, 0);
			let sourceWindow = draggedTab?.ownerDocument?.defaultView;
			// Ignore the real source drag and repeated destination events, but replace stale source state left by the previous transfer.
			if(sourceWindow == gWindow || DraggingTab?.external && DraggingTab.draggedTab == draggedTab) { return; }
			let tabs = [ draggedTab ];
			for(let i = 1; i < e.dataTransfer.mozItemCount; i++) {
				let tab = e.dataTransfer.mozGetDataAt(TabDrag.TYPE, i);
				if(tab) { tabs.push(tab); }
			}
			let tabSet = new Set(tabs);
			if(!sourceWindow?.tabGroups?.TabView?._window || sourceWindow == gWindow || PrivateBrowsing.isPrivate(sourceWindow) != PrivateBrowsing.isPrivate(gWindow)
			|| tabSet.size != tabs.length || tabs.some(tab => tab.ownerDocument?.defaultView != sourceWindow || tab.splitview?.tabs.some(splitTab => !tabSet.has(splitTab)))) { return; }
			// Native dragexit is unreliable between windows, so only the current receiver keeps drag feedback.
			for(let browserWindow of Services.wm.getEnumerator('navigator:browser')) { let frame = browserWindow.tabGroups?.TabView?._window; if(frame != window && frame?.tabGroups.DraggingTab?.external) { frame.tabGroups.DraggingTab.end(); } }
			if(DraggingTab) { DraggingTab.end(); }

			DraggingTab = Object.create(TabDrag.prototype);
			DraggingTab.tabs = tabs.sort((a, b) => (a.index ?? a._tPos) - (b.index ?? b._tPos));
			DraggingTab.draggedTab = draggedTab;
			DraggingTab.items = [];
			DraggingTab.external = true;
			document.body.classList.add('DraggingTab');
			break;

		case 'dragexit':
			if(e.target != e.currentTarget) { return; }
			// no break; leaving the TabView document ends its external drag state
		case 'dragend':
		case 'drop':
			for(let browserWindow of Services.wm.getEnumerator('navigator:browser')) { let drag = browserWindow.tabGroups?.TabView?._window?.tabGroups?.DraggingTab; if(drag?.external) { drag.end(); } }
			break;
	}
};

this.TabDrag.prototype = {
	sibling: null,
	delayedStart: null,

	check: function() {
		return DraggingTab == this;
	},

	handleEvent: function(e) {
		if(!this.check()) { return; }

		switch(e.type) {
			case 'drop':
				this.drop(e);
				// no break; end the drag now

			// If this fires, it means no valid drop occurred, so just end the drag as if nothing happened in the first place.
			case 'dragend':
				this.end();
				break;

			// Leaving a group's expanded tray.
			case 'dragenter':
				// Something went wrong...
				if(!this.dropTarget.expanded) { break; }

				Listeners.remove(this.dropTarget.expanded.tray, 'drop', this);
				Listeners.remove(this.dropTarget.expanded.shield, 'dragenter', this);
				Listeners.add(this.dropTarget.container, 'drop', this);
				this.dropTarget.collapse();

				// collapsing the tray will have unhidden the dragged item
				this.item.hidden = true;
				break;
		}
	},

	finishDragStart: function() {
		if(!this.check()) { return; }

		if(this.delayedStart) {
			this.delayedStart.cancel();
			this.delayedStart = null;
		}
		this.item.hidden = true;

		let sibling;
		if(this.item.isATabItem) {
			sibling = !this.item.isStacked && this.item.parent.children.slice(this.item.parent.children.indexOf(this.item) +1).find(item => !this.items.includes(item));
		} else if(this.item.isAnAppItem) {
			sibling = this.item.nextSibling;
		}
		if(sibling) {
			this.dropHere(sibling);

			// force a flush before animating the transitions, so that it seems like this first space appears immediately
			sibling.container.clientTop;
		}

		document.body.classList.add('DraggingTab');
	},

	getDropTargetNode: function() {
		if(!this.dropTarget) { return null; }

		if(this.dropTarget.isAGroupItem) {
			if(this.dropTarget.expanded) {
				return this.dropTarget.expanded.tray;
			}
			return this.dropTarget.container;
		}
		if(this.dropTarget._appTabsContainer) {
			return this.dropTarget.parentNode;
		}
		return this.dropTarget;
	},

	canDrop: function(e, dropTarget) {
		e.preventDefault();

		if(this.delayedStart) {
			this.delayedStart.cancel();
			this.finishDragStart();
		}

		// global drag tracking
		UI.lastMoveTime = Date.now();

		this.updateTarget(dropTarget);
	},

	updateTarget: function(dropTarget) {
		if(this.dropTarget != dropTarget) {
			// If the drop target changed, we absolutely need to reset the sibling as well.
			if(this.sibling && this.sibling.parent != dropTarget) {
				this.dropHere(null);
			}

			this.updateDropTargetNode(false);
			this.dropTarget = dropTarget;
			this.updateDropTargetNode(true);
		}
	},

	updateDropTargetNode: function(dragOver) {
		let node = this.getDropTargetNode();
		if(node) {
			let method = (dragOver) ? 'add' : 'remove';
			node.classList[method]('dragOver');
			Listeners[method](node, 'drop', this);
		}
	},

	dropHere: function(sibling) {
		// This shouldn't happen, but still better make sure.
		if(sibling == this.item) { return; }

		let siblingToBe = sibling;
		let i = -1;
		let ii = -1;
		let si = -1;
		let dir = 'before';

		if(sibling) {
			// When hovering the previously hovered item, all it can do is shift to the other side.
			if(this.sibling == sibling && sibling.container.classList.contains('space-before')) {
				sibling.container.classList.remove('space-before');
				sibling.container.classList.add('space-after');
				return;
			}

			if(!sibling.isAnAppItem) {
				i = sibling.parent.children.indexOf(sibling);
				ii = sibling.parent.children.indexOf(this.item);
				if(this.sibling) {
					si = sibling.parent.children.indexOf(this.sibling);

					// If the currently spaced item is set in the same group before the just hovered item,
					// the space should be set on the item immediately after.
					if(si > -1 && si < i) {
						i++;
						siblingToBe = sibling.parent.children[i];
					}
				}
			}
			else if(this.sibling && this.sibling.isAnAppItem) {
				let next = this.sibling.nextSibling;
				while(next) {
					if(next == siblingToBe) {
						siblingToBe = siblingToBe.nextSibling;
						break;
					}
					next = next.nextSibling;
				}
			}
		}

		// Hovering the last item of a row should set the space an item next to it instead,
		// as margins of items in flexboxes are still rendered next to the items as usual.
		let columns = (siblingToBe && !siblingToBe.isAnAppItem && sibling.parent._lastTabSize) ? sibling.parent._lastTabSize.columns : 0;
		if(columns > 1) {
			// Don't forget arrays are 0-based
			let c = i +1;

			// Don't count the item currently being dragged, it's invisible.
			if(ii > -1 && ii < i) {
				c--;
			}

			// Is this item the last one in the row?
			if(c % columns == 0) {
				let p = i -1;
				let n = i +1;

				if(ii > -1) {
					if(ii == p) {
						p--;
					} else if(ii == n) {
						n++;
					}
				}

				if(si > -1 && si < p) {
					siblingToBe = sibling.parent.children[n] || null;
				} else {
					siblingToBe = sibling.parent.children[p];
					dir = 'after';
				}
			}
		}

		// Make sure spaces around any previously hovered item are reset.
		if(this.sibling) {
			this.sibling.container.classList.remove('space-before');
			this.sibling.container.classList.remove('space-after');

			let sibling = this.sibling;
			window.requestAnimationFrame(() => {
				sibling.parent.arrange();
			});
		}

		this.sibling = siblingToBe;
		if(this.sibling) {
			this.sibling.container.classList.add('space-'+dir);

			let sibling = this.sibling;
			window.requestAnimationFrame(() => {
				sibling.parent.arrange();
			});
		}
	},

	drop: function(e) {
		return ItemMove.moveTabs(this, e);
	},

	end: function() {
		this.updateDropTargetNode(false);
		if(this.dropTarget && this.dropTarget.expanded) {
			Listeners.remove(this.dropTarget.expanded.shield, 'dragenter', this);
			Listeners.remove(this.dropTarget.expanded.tray, 'drop', this);
		}

		if(this.sibling) {
			this.sibling.container.classList.remove('space-before');
			this.sibling.container.classList.remove('space-after');
		}

		if(!this.external) {
			Listeners.remove(this.container, 'dragend', this);
			if(this.item.tab?._tabViewTabItem == this.item) { this.item.hidden = this.item.isStacked && !this.item._inVisibleStack; }
		}
		document.body.classList.remove('DraggingTab');

		DraggingTab = null;
	}
};

// This will be the HighlighterDrag object created when a group is dragged or resized.
this.DraggingHighlighter = null;

// Called to create a Drag in response to dragging the search box when in highlight mode.
// Parameters:
//   e - The DOM event that kicks off the drag
this.HighlighterDrag = function(e, callback) {
	DraggingHighlighter = this;
	this.item = Search.searchbox;
	this.$item = iQ(this.item);
	this.callback = callback;
	this.started = false;

	Listeners.add(gWindow, 'mousemove', this);
	Listeners.add(gWindow, 'mouseup', this);

	this.startBounds = this.$item.bounds();
	this.startMouse = new Point(e.clientX, e.clientY);
};

this.HighlighterDrag.prototype = {
	minDragDistance: 3,
	_stoppedMoving: null,

	check: function() {
		return DraggingHighlighter == this;
	},

	start: function(isAuto) {
		if(!this.check()) { return; }

		this.started = true;
	},

	handleEvent: function(e) {
		if(!this.check()) { return; }

		switch(e.type) {
			case 'mousemove':
				let mouse = new Point(e.clientX, e.clientY);

				// positioning
				if(!this.started) {
					if(Math.abs(mouse.x - this.startMouse.x) > this.minDragDistance
					|| Math.abs(mouse.y - this.startMouse.y) > this.minDragDistance) {
						this.start();
					}
				}

				this.drag(e);

				e.preventDefault();
				break;

			case 'mouseup':
				this.stop();
				break;
		}
	},

	drag: function(e) {
		if(!this.check() || !this.started) { return; }

		let mouse = new Point(e.clientX, e.clientY);
		let css = {
			left: this.startBounds.left + (mouse.x - this.startMouse.x),
			top: this.startBounds.top + (mouse.y - this.startMouse.y)
		};
		this.$item.css(css);
	},

	stop: function(immediately) {
		if(!this.check()) { return; }

		Listeners.remove(gWindow, 'mousemove', this);
		Listeners.remove(gWindow, 'mouseup', this);

		if(this.callback) {
			this.callback();
		}

		DraggingHighlighter = null;
	}
};
