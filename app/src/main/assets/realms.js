/*
 * Copyright 2026 AndroidPoet
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Finds every blank child window the moment it exists, and hands it to the other privacy
 * scripts before the page can touch it.
 *
 * The engine runs the page scripts in each document it loads, but a frame added with no address
 * starts as a blank document of the page's own origin that the engine injects nothing into. Its
 * window has every API as the engine ships it: WebRTC, which under Tor answers with the phone's
 * real address, the real clock and time zone, the exact canvas. The other scripts treat such a
 * window when the page asks an element for it (contentWindow), but `frames[0]` asks nobody: an
 * indexed property of a window cannot be replaced. So the window is treated when it is made,
 * which only ever happens in one of three ways:
 *
 * - a script inserts the frame: every call that can put an element into a document is followed
 *   by a look at the windows the document now has;
 * - the parser inserts it: a mutation observer's callback runs before the next script the parser
 *   meets, which is the first moment the page could look;
 * - a frame the page already had loads something blank again: its load event passes the
 *   document on the way down, before any listener of the page's.
 *
 * A frame inside a shadow root is not among a window's indexed frames, and the page reaches it
 * only through its element. But a `javascript:` address can still run a script in it, so shadow
 * roots that hold frames are remembered and their frames treated the same way.
 *
 * Not covered, because nothing runs between the engine making the window and the page's script
 * using it: a `javascript:` address that writes a document which builds a further blank frame,
 * and a frame in a shadow root the parser built closed, or that arrived inside a subtree made
 * elsewhere.
 *
 * Each script that has something to do in a child window registers it here. This file runs
 * before them, in every window the engine injects into, and installs itself in each child it
 * finds so that the child's own frames are covered the same way.
 */
(function () {
  'use strict';

  var KEY = Symbol.for('wren.realms');
  var SOURCES = Symbol.for('wren.sources');
  var apply = Reflect.apply;
  var construct = Reflect.construct;
  var defineProperty = Object.defineProperty;
  var getOwn = Object.getOwnPropertyDescriptor;
  var nativeToString = Function.prototype.toString;
  var weakGet = WeakMap.prototype.get;
  var weakSet = WeakMap.prototype.set;
  var weakHas = WeakSet.prototype.has;
  var weakAdd = WeakSet.prototype.add;
  var Observer = window.MutationObserver;
  var observe = Observer && Observer.prototype.observe;
  var disconnect = Observer && Observer.prototype.disconnect;
  var addListener = window.EventTarget.prototype.addEventListener;
  var homeRealm = window;

  // A window this file already runs in: one the engine injected into after a parent had
  // treated it. Its new document still needs watching, which the parent's copy does.
  if (typeof window[KEY] === 'function') {
    window[KEY](undefined, window);
    return;
  }

  // Taken from the instance where the engine keeps them; a page can redefine `length`,
  // `parent` and `document` on its window, and these are what the engine itself would answer.
  function getterOf(owner, name) {
    var descriptor = owner && getOwn(owner, name);
    return descriptor && descriptor.get;
  }
  var lengthGetter = getterOf(window, 'length');
  var parentGetter = getterOf(window, 'parent');
  var documentGetter = getterOf(window, 'document');
  var readyStateGetter = getterOf(window.Document.prototype, 'readyState');
  function ask(getter, target, name) {
    return getter ? apply(getter, target, []) : target[name];
  }

  var getRootNode = window.Node.prototype.getRootNode;
  var hostGetter = window.ShadowRoot && getterOf(window.ShadowRoot.prototype, 'host');
  var shadowRootGetter = getterOf(window.Element.prototype, 'shadowRoot');
  var queryAll = window.DocumentFragment.prototype.querySelectorAll;
  var queryAllBelow = window.Element.prototype.querySelectorAll;
  var listLength = getterOf(window.NodeList.prototype, 'length');
  var addedNodesGetter = window.MutationRecord && getterOf(window.MutationRecord.prototype, 'addedNodes');
  var Reference = window.WeakRef;
  var deref = Reference && Reference.prototype.deref;
  var FRAMES = 'iframe,frame,object';
  var FRAME_WINDOWS = [
    getterOf(window.HTMLIFrameElement && window.HTMLIFrameElement.prototype, 'contentWindow'),
    getterOf(window.HTMLFrameElement && window.HTMLFrameElement.prototype, 'contentWindow'),
    getterOf(window.HTMLObjectElement && window.HTMLObjectElement.prototype, 'contentWindow')
  ];

  var treatments = [];
  var treatmentCount = 0;
  /** Windows another origin owns: looking again throws again, so an insertion skips them. */
  var foreign = new WeakSet();
  var armed = new WeakSet();

  // Shared with the other privacy scripts of this window; whichever runs first installs the
  // toString replacement, which itself reads as native.
  function sourcesOf(window) {
    var map = window[SOURCES];
    if (map) return map;
    map = window === homeRealm ? new WeakMap() : sourcesOf(homeRealm);
    try {
      defineProperty(window, SOURCES, { value: map });
      var FunctionPrototype = window.Function.prototype;
      var toString = FunctionPrototype.toString;
      var masked = function toString() {
        var text = apply(weakGet, map, [this]);
        return text !== undefined ? text : apply(nativeToString, this, []);
      };
      apply(weakSet, map, [masked, apply(nativeToString, toString, [])]);
      defineProperty(FunctionPrototype, 'toString', { value: masked, writable: true, configurable: true });
    } catch (ignored) {}
    return map;
  }

  function register(treatment, reused) {
    if (typeof treatment === 'function') treatments[treatmentCount++] = treatment;
    if (reused) {
      try { arm(reused); } catch (ignored) {}
    }
  }

  /** Gives [child] this file and every registered treatment, once. */
  function adopt(child) {
    try { defineProperty(child, KEY, { value: register }); } catch (ignored) { return; }
    try { watch(child); } catch (ignored) {}
    for (var i = 0; i < treatmentCount; i++) {
      try { treatments[i](child); } catch (ignored) {}
    }
  }

  /**
   * Every same-origin window below [view] that has not been treated gets it now. [thorough]
   * looks again at the windows another origin owned last time: one may have been sent back to
   * a blank document since.
   */
  function sweep(view, thorough, depth) {
    var count;
    try { count = ask(lengthGetter, view, 'length'); } catch (ignored) { return; }
    for (var i = 0; i < count; i++) {
      var child;
      try { child = view[i]; } catch (ignored) { continue; }
      if (!child) continue;
      if (!thorough && apply(weakHas, foreign, [child])) continue;
      try {
        if (typeof child[KEY] !== 'function') adopt(child);
        else arm(child);
      } catch (ignored) {
        apply(weakAdd, foreign, [child]);
        continue;
      }
      if (depth < 16) sweep(child, thorough, depth + 1);
    }
  }

  /** Shadow roots seen holding a frame: weakly, so a discarded component is not kept alive. */
  var shadows = [];
  var shadowCount = 0;
  var shadowsSeen = new WeakSet();

  function framesIn(root, query) {
    var found = apply(query, root, [FRAMES]);
    return apply(listLength, found, []) > 0 ? found : null;
  }

  /** Remembers the shadow root [node] is in, or is, when it holds a frame. */
  function noteShadowOf(node) {
    if (!hostGetter) return;
    try {
      var root = apply(getRootNode, node, []);
      // Throws for anything but a shadow root.
      apply(hostGetter, root, []);
      noteShadow(root);
    } catch (ignored) {}
  }
  function noteShadow(root) {
    if (!Reference || apply(weakHas, shadowsSeen, [root]) || !framesIn(root, queryAll)) return;
    apply(weakAdd, shadowsSeen, [root]);
    shadows[shadowCount++] = construct(Reference, [root]);
  }

  /** The open shadow roots among [element] and what is below it, as the parser leaves them. */
  function noteShadowsBelow(element) {
    if (!shadowRootGetter) return;
    try {
      var own = apply(shadowRootGetter, element, []);
      if (own) noteShadow(own);
      var all = apply(queryAllBelow, element, ['*']);
      var count = apply(listLength, all, []);
      for (var i = 0; i < count; i++) {
        var root = apply(shadowRootGetter, all[i], []);
        if (root) noteShadow(root);
      }
    } catch (ignored) {}
  }

  function sweepShadows() {
    var kept = 0;
    for (var i = 0; i < shadowCount; i++) {
      var reference = shadows[i];
      var root = apply(deref, reference, []);
      if (!root) continue;
      shadows[kept++] = reference;
      try {
        var found = framesIn(root, queryAll);
        var count = found ? apply(listLength, found, []) : 0;
        for (var f = 0; f < count; f++) adoptFrame(found[f]);
      } catch (ignored) {}
    }
    for (var gone = kept; gone < shadowCount; gone++) shadows[gone] = undefined;
    shadowCount = kept;
  }

  function adoptFrame(element) {
    for (var g = 0; g < FRAME_WINDOWS.length; g++) {
      if (!FRAME_WINDOWS[g]) continue;
      var child;
      try { child = apply(FRAME_WINDOWS[g], element, []); } catch (ignored) { continue; }
      // Another origin's window throws on the look, and the engine injects into it itself.
      try {
        if (child && typeof child[KEY] !== 'function') adopt(child);
        if (child) sweep(child, true, 1);
      } catch (ignored) {}
      return;
    }
  }

  /** From the topmost window of this origin that can be reached, so siblings are covered too. */
  function sweepAll(view, thorough) {
    if (shadowCount) sweepShadows();
    var root = view;
    try {
      for (var up = 0; up < 16; up++) {
        var parent = ask(parentGetter, root, 'parent');
        if (!parent || parent === root || typeof parent[KEY] !== 'function') break;
        root = parent;
      }
    } catch (ignored) {}
    sweep(root, thorough, 0);
  }

  // What can put an element into a document while a script is running.
  var INSERTING = [
    ['Node', ['appendChild', 'insertBefore', 'replaceChild']],
    ['Element', ['append', 'prepend', 'before', 'after', 'replaceWith', 'replaceChildren', 'insertAdjacentElement',
      'insertAdjacentHTML', 'setHTMLUnsafe', 'moveBefore']],
    ['CharacterData', ['before', 'after', 'replaceWith']],
    ['DocumentType', ['before', 'after', 'replaceWith']],
    ['Document', ['append', 'prepend', 'replaceChildren', 'moveBefore', 'write', 'writeln', 'execCommand']],
    ['DocumentFragment', ['append', 'prepend', 'replaceChildren', 'moveBefore']],
    ['ShadowRoot', ['setHTMLUnsafe']],
    ['Range', ['insertNode', 'surroundContents']]
  ];
  var INSERTING_SETTERS = [
    ['Element', ['innerHTML', 'outerHTML']],
    ['ShadowRoot', ['innerHTML']],
    ['Document', ['body']]
  ];

  function shaped(wrapper, native) {
    try {
      defineProperty(wrapper, 'name', { value: native.name, configurable: true });
      defineProperty(wrapper, 'length', { value: native.length, configurable: true });
    } catch (ignored) {}
    return wrapper;
  }

  /** Installs the watch in [view]: its inserting calls, and its document. */
  function watch(view) {
    var sources = sourcesOf(view);
    function after(native, deep) {
      return function () {
        try {
          return apply(native, this, arguments);
        } finally {
          noteShadowOf(this);
          if (deep) noteShadowsBelow(this);
          sweepAll(view, false);
        }
      };
    }
    function hide(wrapper, native) {
      try { apply(weakSet, sources, [wrapper, apply(nativeToString, native, [])]); } catch (ignored) {}
    }
    for (var k = 0; k < INSERTING.length; k++) {
      var kind = view[INSERTING[k][0]];
      var proto = kind && kind.prototype;
      var names = INSERTING[k][1];
      if (!proto) continue;
      for (var m = 0; m < names.length; m++) {
        var name = names[m];
        var method = getOwn(proto, name);
        if (!method || typeof method.value !== 'function') continue;
        // The one call that parses a shadow root out of markup.
        var wrapped = shaped(after(method.value, name === 'setHTMLUnsafe'), method.value);
        hide(wrapped, method.value);
        try {
          defineProperty(proto, name, {
            value: wrapped, writable: method.writable, enumerable: method.enumerable, configurable: method.configurable
          });
        } catch (ignored) {}
      }
    }
    for (var o = 0; o < INSERTING_SETTERS.length; o++) {
      var owner = view[INSERTING_SETTERS[o][0]];
      var target = owner && owner.prototype;
      var properties = INSERTING_SETTERS[o][1];
      if (!target) continue;
      for (var s = 0; s < properties.length; s++) {
        var property = properties[s];
        var accessor = getOwn(target, property);
        if (!accessor || !accessor.set) continue;
        var setter = shaped(after(accessor.set), accessor.set);
        hide(setter, accessor.set);
        try {
          defineProperty(target, property, {
            get: accessor.get, set: setter, enumerable: accessor.enumerable, configurable: accessor.configurable
          });
        } catch (ignored) {}
      }
    }
    // document.open() with three arguments is window.open(); with fewer it empties the document
    // and takes every listener off it, this file's among them.
    var documentProto = view.Document && view.Document.prototype;
    var open = documentProto && getOwn(documentProto, 'open');
    if (open && typeof open.value === 'function') {
      var nativeOpen = open.value;
      var opening = shaped(function () {
        var result = apply(nativeOpen, this, arguments);
        try {
          if (result && result !== this && typeof result[KEY] !== 'function') adopt(result);
        } catch (ignored) {
          // Another origin's window: the engine injects into that document itself.
        }
        try {
          if (result === this) listen(this, view);
        } catch (ignored) {}
        return result;
      }, nativeOpen);
      hide(opening, nativeOpen);
      try {
        defineProperty(documentProto, 'open', {
          value: opening, writable: open.writable, enumerable: open.enumerable, configurable: open.configurable
        });
      } catch (ignored) {}
    }
    arm(view);
  }

  function listen(document, view) {
    // A load event passes the document on its way down to the frame it is for, never the
    // window. A frame the parser inserts fires one as it goes in.
    var look = function () { sweepAll(view, true); };
    apply(addListener, document, ['load', look, true]);
    // What the user pastes or drops into an editable page arrives with no call to follow.
    apply(addListener, document, ['input', look, true]);
  }

  /** Watches the document [view] shows now for frames no call put there. */
  function arm(view) {
    var document = ask(documentGetter, view, 'document');
    if (!document || apply(weakHas, armed, [document])) return;
    apply(weakAdd, armed, [document]);
    listen(document, view);
    if (!Observer) return;
    try {
      if (ask(readyStateGetter, document, 'readyState') !== 'loading') return;
      // Only while the parser runs: afterwards every frame arrives through a call above.
      var observer = construct(Observer, [function (records) {
        // A shadow root written in the markup is on its host by the time the host is seen.
        try {
          for (var r = 0; addedNodesGetter && r < records.length; r++) {
            var added = apply(addedNodesGetter, records[r], []);
            var count = apply(listLength, added, []);
            for (var n = 0; n < count; n++) {
              try {
                var root = apply(shadowRootGetter, added[n], []);
                if (root) noteShadow(root);
              } catch (notAnElement) {}
            }
          }
        } catch (ignored) {}
        sweepAll(view, true);
        try {
          if (ask(readyStateGetter, document, 'readyState') !== 'loading') apply(disconnect, observer, []);
        } catch (ignored) {}
      }]);
      apply(observe, observer, [document, { childList: true, subtree: true }]);
    } catch (ignored) {}
  }

  try { defineProperty(window, KEY, { value: register }); } catch (ignored) { return; }
  watch(window);
})();
