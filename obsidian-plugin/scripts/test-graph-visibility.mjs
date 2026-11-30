import assert from "node:assert/strict";
import process from "node:process";
import {
  appendGraphVisibilityFilter,
  GraphVisibilityController,
  graphVisibilityFilter,
  stripGraphVisibilityFilter,
} from "../src/graph-visibility.ts";

const folder = 'Zotero Literature/Research "A"';
const filter = graphVisibilityFilter(folder);
assert.equal(filter, '-path:"Zotero Literature/Research \\"A\\""');
assert.equal(appendGraphVisibilityFilter("", folder), filter);

const original = "tag:#important OR file:Bayes";
const combined = appendGraphVisibilityFilter(original, folder);
assert.equal(stripGraphVisibilityFilter(combined, folder), original);
assert.equal(appendGraphVisibilityFilter(combined, folder), combined);
assert.equal(stripGraphVisibilityFilter("file:Bayes", folder), null);

function makeGraphEngine(search, onUpdate) {
  const control = {
    value: search,
    getValue() {
      return this.value;
    },
    setValue(value) {
      this.value = value;
    },
  };
  return {
    filterOptions: { search: control },
    updateSearch() {
      onUpdate?.(control.value);
    },
  };
}

function globalGraph(search, onOptionsChange) {
  const view = {
    _loaded: true,
    getState() {
      return {};
    },
  };
  view.dataEngine = makeGraphEngine(search, onOptionsChange);
  return view;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function localGraph(search = "") {
  const view = {
    _loaded: true,
    state: {
      file: "C0 Root Demo.md",
      options: { search, localJumps: 1 },
    },
    getState() {
      return clone(this.state);
    },
    async setState(nextState, result) {
      assert.equal(result.history, false);
      this.state = clone(nextState);
      this.engine.filterOptions.search.setValue(nextState.options.search);
      this.onOptionsChange?.();
    },
  };
  view.engine = makeGraphEngine(search);
  return view;
}

let saveCount = 0;
const graphInstance = {
  options: { search: original, showTags: true },
  saveOptions() {
    saveCount += 1;
  },
};
const global = globalGraph(original, (search) => {
  graphInstance.options = { ...graphInstance.options, search };
});
const local = localGraph();
let layoutSaveCount = 0;
local.onOptionsChange = () => {
  layoutSaveCount += 1;
};
const workspace = {
  getLeavesOfType(type) {
    if (type === "graph") return [{ view: global }];
    if (type === "localgraph") return [{ view: local }];
    return [];
  },
};
const controller = new GraphVisibilityController({
  workspace,
  internalPlugins: { plugins: { graph: { instance: graphInstance } } },
});

assert.deepEqual(await controller.apply(true, folder), {
  updated: 3,
  failed: 0,
});
assert.equal(global.dataEngine.filterOptions.search.getValue(), combined);
assert.equal(graphInstance.options.search, combined);
assert.equal(graphInstance.options.showTags, true);
assert.equal(local.getState().options.search, filter);
assert.equal(local.engine.filterOptions.search.getValue(), filter);
assert.equal(layoutSaveCount, 1);
assert.equal(saveCount, 1);
assert.deepEqual(await controller.apply(true, folder), {
  updated: 0,
  failed: 0,
});

const laterSearch = appendGraphVisibilityFilter("tag:#later", folder);
global.dataEngine.filterOptions.search.setValue(laterSearch);
graphInstance.options = {
  ...graphInstance.options,
  search: laterSearch,
};
assert.deepEqual(await controller.apply(false, folder), {
  updated: 3,
  failed: 0,
});
assert.equal(global.dataEngine.filterOptions.search.getValue(), "tag:#later");
assert.equal(graphInstance.options.search, "tag:#later");
assert.equal(local.getState().options.search, "");
assert.equal(layoutSaveCount, 2);

const changedFolder = "Zotero Literature/Archive";
await controller.apply(true, folder);
await controller.apply(true, changedFolder);
assert.equal(
  graphInstance.options.search,
  appendGraphVisibilityFilter("tag:#later", changedFolder),
);
await controller.apply(false, changedFolder);
assert.equal(graphInstance.options.search, "tag:#later");

const unopenedGraphInstance = {
  options: { search: "tag:#default", showTags: false },
  saveOptions() {
    saveCount += 1;
  },
};
const unopenedController = new GraphVisibilityController({
  workspace: { getLeavesOfType: () => [] },
  internalPlugins: { plugins: { graph: { instance: unopenedGraphInstance } } },
});
assert.deepEqual(await unopenedController.apply(true, folder), {
  updated: 1,
  failed: 0,
});
assert.equal(
  unopenedGraphInstance.options.search,
  appendGraphVisibilityFilter("tag:#default", folder),
);
assert.deepEqual(await unopenedController.apply(false, folder), {
  updated: 1,
  failed: 0,
});
assert.equal(unopenedGraphInstance.options.search, "tag:#default");
assert.equal(unopenedGraphInstance.options.showTags, false);

process.stdout.write("Graph visibility filter checks passed.\n");
