import assert from "node:assert/strict";
import console from "node:console";
import { readFileSync } from "node:fs";
import { runWhenElementMounted } from "../src/utils/run-when-element-mounted.ts";

const observers = [];
class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.disconnected = false;
    observers.push(this);
  }

  observe() {}

  disconnect() {
    this.disconnected = true;
  }

  trigger() {
    if (!this.disconnected) this.callback([], this);
  }
}

function createWindow() {
  const nodes = new Map();
  return {
    nodes,
    window: {
      document: {
        documentElement: {},
        getElementById: (id) => nodes.get(id) ?? null,
      },
      MutationObserver: FakeMutationObserver,
    },
  };
}

const deferred = createWindow();
let bindCount = 0;
runWhenElementMounted(deferred.window, "late-control", () => bindCount++);
assert.equal(bindCount, 0);
assert.equal(observers.length, 1);

// The sentinel must follow every control bound by the preferences page.
const markup = readFileSync("addon/content/preferences.xhtml", "utf8");
const hooks = readFileSync("src/hooks.ts", "utf8");
const sentinel = 'id="zotero-prefpane-__addonRef__-ready"';
assert.ok(
  markup.indexOf(sentinel) >
    markup.indexOf('id="zotero-prefpane-__addonRef__-collectionsScopeStatus"'),
);
assert.ok(
  markup.indexOf(sentinel) >
    markup.indexOf('id="zotero-prefpane-__addonRef__-collectionsRefresh"'),
);
assert.ok(hooks.includes('"zotero-prefpane-zoteroobsidianbridge-ready"'));
const staged = createWindow();
let stagedBindings = 0;
runWhenElementMounted(staged.window, "ready", () => {
  assert.ok(staged.nodes.has("collectionsScopeStatus"));
  assert.ok(staged.nodes.has("collectionsScopeSave"));
  stagedBindings++;
});
staged.nodes.set("collectionsScopeLibraries", {});
observers[1].trigger();
assert.equal(stagedBindings, 0);
staged.nodes.set("collectionsScopeSave", {});
staged.nodes.set("collectionsScopeStatus", {});
staged.nodes.set("ready", {});
observers[1].trigger();
assert.equal(stagedBindings, 1);
deferred.nodes.set("late-control", {});
observers[0].trigger();
assert.equal(bindCount, 1);
assert.equal(observers[0].disconnected, true);
observers[0].trigger();
assert.equal(bindCount, 1);

const present = createWindow();
present.nodes.set("ready-control", {});
runWhenElementMounted(present.window, "ready-control", () => bindCount++);
assert.equal(bindCount, 2);
assert.equal(observers.length, 2);

console.log(
  "Preference binding waits for late controls and runs exactly once.",
);
