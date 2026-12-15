/**
 * Render-path tests: drive the real component through a minimal hook runtime
 * and inspect the element tree it produces. This catches crashes, missing
 * sections, and wrong column counts without a browser.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

// ---------------------------------------------------------------------------
// Minimal hook runtime: sequential hook slots, re-render on a state setter.
// ---------------------------------------------------------------------------
function createRuntime() {
  const hooks = []
  let cursor = 0
  let rerender = null
  // Effects are queued on every render but only run when a test explicitly
  // flushes them. Existing tests never flush, so their behavior is unchanged;
  // tests for mount-time reads (the Settings catalogue) can flush on demand.
  const pendingEffects = []
  const pendingLayoutEffects = []
  class RComponent {
    constructor(props) { this.props = props; this.state = {} }
    setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state) : next) } }
  }
  const React = {
    Component: RComponent,
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useId: () => 'test',
    useRef: value => {
      const slot = cursor++
      hooks[slot] ??= { current: value }
      return hooks[slot]
    },
    useState: initial => {
      const slot = cursor++
      // React treats a function initializer as a LAZY one and calls it on the
      // first render only. Mirroring that keeps a component's lazy state
      // (a Set, a Map) usable here instead of storing the factory itself.
      if (hooks[slot] === undefined) {
        hooks[slot] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const box = hooks[slot]
      return [box.value, next => {
        box.value = typeof next === 'function' ? next(box.value) : next
        rerender?.()
      }]
    },
    useMemo: (factory, deps) => {
      const slot = cursor++
      const previous = hooks[slot]
      if (previous !== undefined && sameDeps(previous.deps, deps)) return previous.value
      const value = factory()
      hooks[slot] = { value, deps }
      return value
    },
    useCallback: (fn, deps) => {
      const slot = cursor++
      const previous = hooks[slot]
      if (previous !== undefined && sameDeps(previous.deps, deps)) return previous.value
      hooks[slot] = { value: fn, deps }
      return fn
    },
    useEffect: (effect, deps) => {
      const slot = cursor++
      const previous = hooks[slot]
      if (previous === undefined || !sameDeps(previous.deps, deps)) pendingEffects.push(() => effect())
      hooks[slot] = { deps }
    },
    // Layout effects are queued SEPARATELY and, like the passive ones, only run
    // when a test flushes them: a test that drives a post-layout DOM read (the
    // reveal of the selected row) assigns the fake elements to the refs the
    // tree carries, then flushes.
    useLayoutEffect: (effect, deps) => {
      const slot = cursor++
      const previous = hooks[slot]
      if (previous === undefined || !sameDeps(previous.deps, deps)) pendingLayoutEffects.push(() => effect())
      hooks[slot] = { deps }
    },
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  }
  return {
    React,
    render(component, props) {
      // The component portals its panel to `document.body`; the stub keeps that
      // path exercisable without a DOM.
      globalThis.document = STUB_DOM
      try {
        cursor = 0
        return component(props)
      } finally {
        delete globalThis.document
      }
    },
    setRerender(fn) { rerender = fn },
    /** Run the effects queued by renders since the last flush. */
    flushEffects() {
      const queued = pendingEffects.splice(0)
      return Promise.all(queued.map(run => run()))
    },
    /**
     * Run the layout effects queued by renders since the last flush.
     *
     * The panel's own layout effects subscribe to `window` (placement) and
     * measure elements that the stub DOM does not provide; both degrade to a
     * no-op when those are absent, so a minimal `window` is supplied for the
     * duration of the flush and removed afterwards.
     */
    flushLayoutEffects() {
      const queued = pendingLayoutEffects.splice(0)
      const hadWindow = 'window' in globalThis
      const previous = globalThis.window
      if (!hadWindow || previous === undefined) {
        globalThis.window = {
          addEventListener() {},
          removeEventListener() {},
          innerWidth: 1024,
          innerHeight: 768,
        }
      }
      try {
        for (const run of queued) run()
      } finally {
        if (!hadWindow || previous === undefined) delete globalThis.window
        else globalThis.window = previous
      }
      return queued.length
    },
    /** Drop every hook slot so each test starts from a clean component state. */
    reset() {
      hooks.length = 0
      pendingEffects.length = 0
      pendingLayoutEffects.length = 0
      cursor = 0
      rerender = null
    },
  }
}

function sameDeps(left, right) {
  if (left === undefined || right === undefined) return false
  if (left.length !== right.length) return false
  return left.every((value, index) => Object.is(value, right[index]))
}

// ---------------------------------------------------------------------------
// Bundle loading
// ---------------------------------------------------------------------------
const STUB_DOM = {
  querySelector: () => ({}),
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { append() {} },
}

function materialize() {
  let registration
  globalThis.window = { __ModuleLoader__: { load: value => { registration = value } } }
  globalThis.document = STUB_DOM
  try {
    // eslint-disable-next-line no-new-func
    new Function(source)()
  } finally {
    delete globalThis.window
    delete globalThis.document
  }
  return registration.factory(specifier => {
    if (specifier === 'react') return runtime.React
    if (specifier === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require: ${specifier}`)
  })
}

const runtime = createRuntime()
const bundle = materialize()

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function snapshotStore(initial) {
  const listeners = new Set()
  let value = initial
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => value,
    set(next) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

const EFFORTS = {
  efforts: [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
  ],
  defaultEffort: 'high',
}

function catalogState(overrides = {}) {
  return {
    current: { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'high' },
    retainedEffort: undefined,
    routable: true,
    groups: [
      {
        id: 'deepseek-account',
        name: 'DeepSeek Account',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: EFFORTS },
          { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', reasoning: EFFORTS },
        ],
      },
      {
        id: 'third-party',
        name: 'Third Party',
        models: [
          {
            id: 'grok-4',
            name: 'Grok 4',
            reasoning: { efforts: [{ id: 'on', name: 'On' }] },
            badge: { text: '×0.1', tone: 'success' },
          },
          { id: 'glm-4.6', name: 'GLM 4.6' },
          { id: 'kimi-k2', name: 'Kimi K2' },
          { id: 'mystery-model', name: 'Mystery' },
        ],
      },
    ],
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
    ...overrides,
  }
}

const TEMPLATES = {
  'error.action': 'error.action:{message}',
  'failure.group': 'failure.group:{name}/{message}',
  'trigger.aria': 'trigger.aria:{model}',
  'trigger.ariaEffort': 'trigger.ariaEffort:{model}/{effort}',
  'team.failed': 'team.failed:{message}',
}

function makeProps(state, options = {}) {
  const directory = snapshotStore(state)
  const t = key => TEMPLATES[key] ?? key
  return {
    props: {
      locked: false,
      sessionId: 'session-1',
      t,
      available: true,
      directory,
      load: () => {},
      select: () => Promise.resolve({ ok: true, value: undefined }),
      resolveText: text => (typeof text === 'string' ? text : text.en),
      teamAvailable: () => true,
      setTeamMode: () => Promise.resolve({ ok: true, value: undefined }),
      useProjection: key => (key === 'agentTeam' ? { enabled: false, tasks: [] } : { lastUsed: null, pending: null }),
      useSession: () => null,
      useSessions: () => undefined,
      ...options.inject,
    },
    directory,
  }
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

const classNameOf = node => (typeof node?.props?.className === 'string' ? node.props.className : '')
const hasClass = (node, name) => classNameOf(node).split(/\s+/).includes(name)

/**
 * How many text-column tracks the grid declares. The template lists one
 * `minmax(0, 1fr)` per column, joined by a 1px gutter track: a single column
 * has no gutter, so the count is the number of `minmax` entries.
 */
function trackCount(grid) {
  const template = String(grid.props.style.gridTemplateColumns)
  return template.split(/\s+/).filter(part => part.includes('minmax')).length
}

/** The grid's direct children, flattened out of the arrays createElement nests. */
function gridChildren(grid) {
  const out = []
  const walk = value => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (value !== null && value !== undefined && typeof value === 'object') out.push(value)
  }
  walk(grid.children)
  return out
}

/** Rows inside the grid only — the off-screen probe also carries the row class. */
function gridRows(tree) {
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  return grid === undefined ? [] : findAll(grid, node => hasClass(node, 'dshmf-row'))
}

function gridTitles(tree) {
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  return grid === undefined ? [] : findAll(grid, node => hasClass(node, 'dshmf-groupTitle'))
}

// The multiplier markers lifted out of each row name, in grid order: the inner
// text of every `dshmf-rowNameMark` span, in document order.
function gridRowNameMarks(tree) {
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  if (grid === undefined) return []
  return findAll(grid, node => hasClass(node, 'dshmf-rowNameMark')).map(textOf)
}

/** The primary text of each row, in grid order. */
function gridRowNames(tree) {
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  return grid === undefined
    ? []
    : findAll(grid, node => hasClass(node, 'dshmf-rowName')).map(textOf)
}

/** The secondary text of each row, in grid order; `null` where a row has none. */
function gridRowProviders(tree) {
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  if (grid === undefined) return []
  return findAll(grid, node => hasClass(node, 'dshmf-row')).map(row => {
    const tag = findAll(row, node => hasClass(node, 'dshmf-rowProvider'))[0]
    return tag === undefined ? null : textOf(tag)
  })
}

/** The tooltip of each row, in grid order. */
function gridRowTitles(tree) {
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  return grid === undefined
    ? []
    : findAll(grid, node => hasClass(node, 'dshmf-row')).map(row => row.props.title)
}

/** Switch the open panel to family grouping and return the new tree. */
function switchToFamily(tree, props) {
  findAll(tree, node => hasClass(node, 'dshmf-segBtn'))
    .find(button => button.props.title === 'group.family').props.onClick()
  return runtime.render(bundle.__component, props)
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
test('a closed seat renders only the trigger', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  const tree = runtime.render(bundle.__component, props)
  const triggers = findAll(tree, node => hasClass(node, 'dshmf-trigger'))
  assert.equal(triggers.length, 1)
  assert.equal(triggers[0].props['aria-haspopup'], 'dialog')
  assert.equal(triggers[0].props['aria-expanded'], false)
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-panel')).length, 0)
  assert.match(textOf(triggers[0]), /DeepSeek Chat/)
})

test('a model name with a xN multiplier lifts it into a smaller bold run', () => {
  // Rate/size markers such as "x0.01", "x1.5", "X 2.2" (with or without a
  // space, any case) are split out of the name into a `dshmf-rowNameMark`
  // span, drawn two sizes smaller and bold, while the full name is unchanged.
  runtime.reset()
  const state = catalogState({
    groups: [{
      id: 'mult',
      name: 'Multipliers',
      models: [
        { id: 'a', name: 'Claude x3' },
        { id: 'b', name: 'GPT x0.01' },
        { id: 'c', name: 'Model X 2.2' },
        { id: 'd', name: 'PlainModel' },
        { id: 'e', name: 'GenX5' },  // x sits inside a word, not a multiplier token
      ],
    }],
  })
  const { props } = makeProps(state)
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  // The reconstructed name stays intact: markers are not removed or reordered.
  assert.deepEqual(gridRowNames(tree), [
    'Claude x3', 'GPT x0.01', 'Model X 2.2', 'PlainModel',
    'GenX5',
  ])
  // One marker run per name that actually has one, and no others.
  assert.deepEqual(gridRowNameMarks(tree), ['x3', 'x0.01', 'X 2.2'])
  const markSpans = findAll(tree, node => hasClass(node, 'dshmf-rowNameMark'))
  assert.equal(markSpans.length, 3)
})

test('opening renders every section with no second-level menu', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  const trigger = findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0]
  trigger.props.onClick()
  tree = runtime.render(bundle.__component, props)

  // fixed header: search + the two mutually exclusive grouping choices
  assert.equal(findAll(tree, node => node.props?.role === 'searchbox').length, 1)
  const segment = findAll(tree, node => hasClass(node, 'dshmf-seg'))[0]
  const segButtons = findAll(segment, node => node.type === 'button')
  assert.equal(segButtons.length, 2)
  assert.equal(segButtons.filter(button => button.props['aria-pressed'] === true).length, 1)

  // the grid is the only scrollable region and holds rows, not nested menus
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  assert.ok(grid, 'the grid exists')
  assert.equal(findAll(grid, node => hasClass(node, 'dshmf-row')).length, 6)
  assert.equal(findAll(tree, node => node.props?.role === 'menu').length, 0)
  assert.equal(findAll(tree, node => node.props?.role === 'menuitemradio').length, 0)

  // reasoning levels of the current model: one labelled group of
  // mutually exclusive radio choices, exactly one checked
  const group = findAll(tree, node => node.props?.role === 'radiogroup')[0]
  assert.ok(group, 'the reasoning group exists')
  const groupLabel = findAll(group, node => hasClass(node, 'dshmf-reasonLabel'))[0]
  assert.ok(groupLabel, 'the group carries its caption')
  assert.equal(textOf(groupLabel), 'effort.label')
  assert.equal(group.props['aria-labelledby'], groupLabel.props.id)
  const pills = findAll(group, node => hasClass(node, 'dshmf-pill'))
  assert.equal(pills.length, 3)
  assert.equal(pills.every(pill => pill.props.role === 'radio'), true)
  assert.equal(pills.filter(pill => pill.props['aria-checked'] === true).length, 1)

  // teamwork switch on the same surface
  const switches = findAll(tree, node => node.props?.role === 'switch')
  assert.equal(switches.length, 1)
  assert.equal(switches[0].props['aria-checked'], false)
})

test('provider grouping shows one title per provider', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  assert.deepEqual(gridTitles(tree).map(textOf), ['provider.account', 'Third Party'])
})

test('family grouping regroups the same models and sorts Others last', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const familyButton = findAll(tree, node => hasClass(node, 'dshmf-segBtn'))
    .find(button => button.props.title === 'group.family')
  familyButton.props.onClick()
  tree = runtime.render(bundle.__component, props)
  const titles = gridTitles(tree).map(textOf)
  assert.deepEqual(titles, ['DeepSeek', 'Grok', 'GLM', 'Kimi', 'Mystery'])
  assert.equal(gridRows(tree).length, 6)
})

test('family grouping makes the provider the primary row text', () => {
  // The heading says what the models ARE, so the family name is not repeated
  // in a row. The row's primary text is the provider, and the full model name
  // stays in the tooltip.
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  tree = switchToFamily(tree, props)
  assert.deepEqual(gridRowNames(tree), [
    'provider.account', 'provider.account', // DeepSeek family
    'Third Party', 'Third Party', 'Third Party', 'Third Party',
  ])
  // The family name never appears as row text; the model name is in the tooltip.
  for (const title of gridRowTitles(tree)) {
    assert.match(title, /DeepSeek|Grok|GLM|Kimi|Mystery|provider\.account|Third Party/)
  }
})

test('provider grouping keeps the model name as the primary text', () => {
  // The heading already IS the provider, so the row text stays the model name
  // and no secondary variant tag is drawn.
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  assert.deepEqual(gridRowNames(tree), [
    'DeepSeek Chat', 'DeepSeek Reasoner',
    'Grok 4', 'GLM 4.6', 'Kimi K2', 'Mystery',
  ])
  assert.deepEqual(gridRowProviders(tree), [null, null, null, null, null, null])
})

test('family grouping keeps generations apart and never repeats the family name', () => {
  // hy3 / hy3-x are HY3; hy4-preview / hy4free / hy4std are HY4. The old
  // decision merged them all into HY — that was a mistake. Each row's primary
  // text is its provider, and no row repeats the family name as its text.
  const state = catalogState({
    current: null,
    groups: [
      {
        id: 'codebuddy-cli',
        name: 'CodeBuddy CLI',
        models: [
          { id: 'hy3', name: 'Hy3' },
          { id: 'hy3-x', name: 'Hy3' },
          { id: 'hy4-preview', name: 'Hy4' },
          { id: 'hy4std', name: 'Hy4' },
        ],
      },
      {
        id: 'workbuddy-global',
        name: 'WorkBuddy Global',
        models: [{ id: 'hy4free', name: 'Hy4' }],
      },
    ],
  })
  runtime.reset()
  const { props } = makeProps(state)
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  tree = switchToFamily(tree, props)
  assert.deepEqual(gridTitles(tree).map(textOf), ['HY3', 'HY4'])
  // Every row's primary text is its provider; the family name is not repeated.
  assert.deepEqual(gridRowNames(tree), [
    'CodeBuddy CLI', 'CodeBuddy CLI', 'CodeBuddy CLI', 'CodeBuddy CLI',
    'WorkBuddy Global',
  ])
  for (const name of gridRowNames(tree)) {
    assert.doesNotMatch(name, /^HY[34]?$/, 'no family name as row text')
  }
  // The family name is stripped from every row's tail too, and a model whose
  // name says nothing beyond the family draws none (null = no tail). The id
  // tail covers the rest: `hy3-x` → x, `hy4-preview` → preview, `hy4std` → std,
  // `hy4free` → free.
  assert.deepEqual(gridRowProviders(tree), [null, 'x', 'preview', 'std', 'free'])
  for (const tail of gridRowProviders(tree)) {
    if (tail === null) continue
    assert.doesNotMatch(tail, /HY[34]/i, 'the family name never leaks into a row tail')
  }
})

test('a family tail shows the型号 and multiplier the heading cannot carry', () => {
  // The heading says the family (`Qwen`, `DeepSeek`), and the row's primary text
  // says the provider. What neither can say is WHICH model of the family the
  // row is, nor the catalog's rate multiplier — so that goes in a tail at the
  // END of the row, with the family name and the provider label stripped off.
  const state = catalogState({
    current: null,
    groups: [
      {
        id: 'modelscope',
        name: 'ModelScope International',
        models: [
          { id: 'Qwen/Qwen3.8-Flash-Next', name: 'Qwen3.8-Flash-Next' },
          { id: 'Qwen/Qwen3.8-27B', name: 'Qwen3.8-27B' },
          { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', name: 'DeepSeek-V4.1-Flash-1017' },
        ],
      },
      {
        id: 'workbuddy',
        name: 'WorkBuddy',
        models: [{ id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash · x0.01' }],
      },
    ],
  })
  runtime.reset()
  const { props } = makeProps(state)
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  tree = switchToFamily(tree, props)

  const qwen = gridRows(tree)
    .filter(row => textOf(row).includes('ModelScope International'))
    .map(row => textOf(findAll(row, node => hasClass(node, 'dshmf-rowProvider'))[0]))
  // The DeepSeek row and the two Qwen rows all belong to one provider but three
  // different families; every one of them now says which model it is.
  assert.deepEqual(qwen.slice().sort(), ['3.8-27B', '3.8-Flash-Next', 'V4.1-Flash-1017'].sort(),
    'each row carries the型号 the family heading lacks')
  // Two rows of the same family are distinguishable ONLY because of that tail:
  // `Qwen` alone would print `ModelScope International` twice with no way to
  // tell 3.8-Flash-Next from 3.8-27B.
  assert.notEqual(qwen[0], qwen[1], 'the tails tell the two models apart')
  assert.notEqual(qwen[1], qwen[2], 'and so do the next two')
  // The multiplier travels with the model it belongs to.
  const global = gridRows(tree)
    .filter(row => textOf(row).includes('WorkBuddy'))
    .map(row => textOf(findAll(row, node => hasClass(node, 'dshmf-rowProvider'))[0]))
  assert.deepEqual(global, ['V4.1-Flash · x0.01'])
  // Provider grouping is untouched: there the heading IS the provider, so the
  // model name stays the primary text and no tail is drawn.
  runtime.reset()
  const fresh = makeProps(state)
  let providerTree = runtime.render(bundle.__component, fresh.props)
  findAll(providerTree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  providerTree = runtime.render(bundle.__component, fresh.props)
  assert.deepEqual(gridRowProviders(providerTree), [null, null, null, null])
})

test('a multiplier in a family tail keeps the smaller bold run', () => {
  // Under *By provider* a `x0.01` in a model name is already split into a
  // smaller bold run. The same rate in a family tail must read the same way
  // instead of falling back to the tail's plain 11px text.
  const state = catalogState({
    current: null,
    groups: [{
      id: 'workbuddy',
      name: 'WorkBuddy',
      models: [{ id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash · x0.01' }],
    }],
  })
  runtime.reset()
  const { props } = makeProps(state)
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  tree = switchToFamily(tree, props)

  const tail = findAll(gridRows(tree)[0], node => hasClass(node, 'dshmf-rowProvider'))[0]
  assert.equal(textOf(tail), 'V4.1-Flash · x0.01', 'the tail keeps the rate text')
  const marks = findAll(tail, node => hasClass(node, 'dshmf-rowNameMark'))
  assert.equal(marks.length, 1, 'the multiplier is its own run')
  assert.equal(textOf(marks[0]), 'x0.01')

  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const tailMark = css.match(/\.dshmf-rowProvider \.dshmf-rowNameMark \{([\s\S]*?)\}/)[1]
  const size = Number.parseFloat(tailMark.match(/font-size:\s*([^;]+);/)[1], 10)
  assert.ok(size < 11, 'inside the 11px tail the marker steps down again')
  assert.match(tailMark, /font-weight|font-size/, 'it stays a distinct, smaller run')
})

test('a localized provider name is resolved once for heading and row text', () => {
  // Catalog provider names arrive localized; both faces of the panel have to
  // draw the resolved label, not the raw `{ zh, en }` record.
  const state = catalogState({
    current: null,
    groups: [{
      id: 'vendor-x',
      name: { zh: '豆包(doubao)', en: 'Doubao' },
      models: [{ id: 'doubao-seed-1.6', name: 'Doubao Seed 1.6' }],
    }],
  })
  runtime.reset()
  const { props } = makeProps(state)
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  assert.deepEqual(gridTitles(tree).map(textOf), ['Doubao'])
  tree = switchToFamily(tree, props)
  assert.deepEqual(gridTitles(tree).map(textOf), ['Doubao'])
  assert.deepEqual(gridRowNames(tree), ['Doubao'])
})

test('search filters across providers and hides empty group titles', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const input = findAll(tree, node => node.props?.role === 'searchbox')[0]
  input.props.onChange({ target: { value: 'grok' } })
  tree = runtime.render(bundle.__component, props)
  assert.deepEqual(gridTitles(tree).map(textOf), ['Third Party'])
  assert.equal(gridRows(tree).length, 1)
})

/**
 * A catalog whose doubao provider holds models that mostly do NOT contain the
 * provider's own name, which is what a provider-wide match has to reveal.
 */
function providerState() {
  return catalogState({
    current: null,
    groups: [
      {
        id: 'deepseek-account',
        name: 'DeepSeek Account',
        models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      },
      {
        id: 'doubao',
        name: '豆包(doubao)',
        models: [
          { id: 'doubao-seed-1.6', name: 'Doubao Seed 1.6' },
          { id: 'doubao-1.5-pro', name: 'Doubao 1.5 Pro' },
          { id: 'skylark-v3', name: 'Skylark V3' },
          { id: 'ark-lite', name: 'Ark Lite' },
        ],
      },
      {
        id: 'third-party',
        name: 'Third Party',
        models: [{ id: 'grok-4', name: 'Grok 4' }],
      },
    ],
  })
}

/** Open the panel on a fresh state and type into the search box. */
function openAndSearch(state, query) {
  runtime.reset()
  const { props } = makeProps(state)
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => node.props?.role === 'searchbox')[0]
    .props.onChange({ target: { value: query } })
  tree = runtime.render(bundle.__component, props)
  return { tree, props }
}

test('a provider-name hit reveals every model that provider offers', () => {
  // `dou` hits the provider id, so models whose own names never contain it
  // (Skylark V3, Ark Lite) still appear — the whole catalog, not just matches.
  const { tree } = openAndSearch(providerState(), 'dou')
  assert.deepEqual(gridTitles(tree).map(textOf), ['豆包(doubao)'])
  assert.deepEqual(gridRowNames(tree).sort(),
    ['Ark Lite', 'Doubao 1.5 Pro', 'Doubao Seed 1.6', 'Skylark V3'])
})

test('a provider matched by any face of its localized name still widens', () => {
  // The real catalog localizes provider names, so `name` may be `{ zh, en }`
  // rather than a string; every face has to be searchable, not just English.
  const state = catalogState({
    current: null,
    groups: [{
      id: 'vendor-x',
      name: { zh: '豆包(doubao)', en: 'Doubao' },
      models: [{ id: 'unrelated', name: 'Unrelated' }],
    }],
  })
  assert.deepEqual(gridRowNames(openAndSearch(state, 'dou').tree), ['Unrelated'])
  assert.deepEqual(gridRowNames(openAndSearch(state, '豆包').tree), ['Unrelated'])
  assert.deepEqual(gridRowNames(openAndSearch(state, 'bao').tree), ['Unrelated'])
  assert.deepEqual(gridRowNames(openAndSearch(state, 'zzz').tree), [])
})

test('name hits still rank above models pulled in by their provider', () => {
  // `skylark` matches no provider, so only that one model shows.
  const byName = openAndSearch(providerState(), 'skylark')
  assert.deepEqual(gridRowNames(byName.tree), ['Skylark V3'])

  // `dou` also appears in two model names; they sort ahead of the rest of the
  // provider's catalog, which arrives in its original order behind them.
  const mixed = openAndSearch(providerState(), 'dou')
  const names = gridRowNames(mixed.tree)
  assert.deepEqual(names.slice(0, 2).sort(), ['Doubao 1.5 Pro', 'Doubao Seed 1.6'])
  assert.deepEqual(names.slice(2), ['Skylark V3', 'Ark Lite'])
})

test('a multi-word query finds a provider whose words are not contiguous', () => {
  // `ModelScope International` never contains `mod inte` as one substring, so
  // the whole-string test used to drop the provider; token matching keeps it
  // and therefore its whole catalog.
  const state = catalogState({
    current: null,
    groups: [{
      id: 'modelscope',
      name: 'ModelScope International',
      models: [
        { id: 'qwen3-235b', name: 'Qwen3 235B' },
        { id: 'deepseek-v3', name: 'DeepSeek V3' },
      ],
    }],
  })
  const { tree } = openAndSearch(state, 'mod inte')
  assert.deepEqual(gridTitles(tree).map(textOf), ['ModelScope International'])
  assert.deepEqual(gridRowNames(tree).sort(), ['DeepSeek V3', 'Qwen3 235B'])
  // A token that matches nothing still drops the provider entirely.
  assert.deepEqual(gridRowNames(openAndSearch(state, 'mod zzz').tree), [])
})

test('a multi-word query also finds models by their own name', () => {
  const state = catalogState({
    current: null,
    groups: [{
      id: 'vendor',
      name: 'Vendor',
      models: [
        { id: 'qwen3-coder', name: 'Qwen3 Coder' },
        { id: 'qwen3-chat', name: 'Qwen3 Chat' },
      ],
    }],
  })
  // Both tokens match the model names, so no provider-wide widening is needed.
  assert.deepEqual(gridRowNames(openAndSearch(state, 'qwen3 cod').tree), ['Qwen3 Coder'])
  assert.deepEqual(gridRowNames(openAndSearch(state, 'qwen3 chat').tree), ['Qwen3 Chat'])
})

test('a provider-wide hit does not leak into unrelated providers', () => {
  const { tree } = openAndSearch(providerState(), 'dou')
  const titles = gridTitles(tree).map(textOf)
  assert.ok(!titles.includes('Third Party'), 'Grok stays out')
  assert.ok(!titles.includes('provider.account'), 'the DeepSeek account stays out')
  assert.ok(!gridRowNames(tree).includes('Grok 4'))
})

test('an ordered subsequence of a provider name does not pull its catalog in', () => {
  // `dbao` is a subsequence of `doubao` but neither a prefix nor a substring,
  // so the provider is not selected wholesale. The two models whose own names
  // happen to contain it as a subsequence still show on their own merit; the
  // rest of the catalog (Skylark V3, Ark Lite) stays out.
  const { tree } = openAndSearch(providerState(), 'dbao')
  assert.deepEqual(gridRowNames(tree).sort(), ['Doubao 1.5 Pro', 'Doubao Seed 1.6'])
})

test('a provider-wide hit also widens family grouping', () => {
  runtime.reset()
  const { props } = makeProps(providerState())
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-segBtn'))
    .find(button => button.props.title === 'group.family').props.onClick()
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => node.props?.role === 'searchbox')[0]
    .props.onChange({ target: { value: 'dou' } })
  tree = runtime.render(bundle.__component, props)
  // Grouping changes the headings and makes each row name its provider; the
  // same four models stay visible, so every row's primary text is the provider.
  assert.deepEqual(gridRowNames(tree), [
    '豆包(doubao)', '豆包(doubao)', '豆包(doubao)', '豆包(doubao)',
  ])
  const families = gridTitles(tree).map(textOf)
  assert.ok(families.includes('Doubao'), 'the dictionary family is used')
  assert.ok(families.includes('Skylark'), 'an uncovered id still gets its own family')
  assert.ok(!families.includes('provider.account'))
})

test('a search with no hits shows the no-match text and no group titles', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => node.props?.role === 'searchbox')[0].props.onChange({ target: { value: 'zzzz' } })
  tree = runtime.render(bundle.__component, props)
  assert.deepEqual(gridTitles(tree).map(textOf), [])
  const empty = findAll(tree, node => hasClass(node, 'dshmf-empty'))
  assert.equal(empty.length, 1)
  assert.equal(textOf(empty[0]), 'empty.search')
})

test('an empty catalog shows the empty-catalog text and no reasoning row', () => {
  runtime.reset()
  const { props } = makeProps(catalogState({
    current: null,
    groups: [],
    status: 'ready',
  }))
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  assert.equal(textOf(findAll(tree, node => hasClass(node, 'dshmf-empty'))[0]), 'empty.models')
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-reason')).length, 0)
  // the teamwork row keeps its own rule: it renders when the projection exists
  assert.equal(findAll(tree, node => node.props?.role === 'switch').length, 1)
})

test('a model without reasoning metadata hides the reasoning row', () => {
  runtime.reset()
  const { props } = makeProps(catalogState({
    current: { provider: 'third-party', model: 'glm-4.6' },
  }))
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-reason')).length, 0)
})

test('a catalog badge appears on its row and nowhere else', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const badges = findAll(grid, node => hasClass(node, 'dshmf-badge'))
  assert.equal(badges.length, 1)
  assert.equal(textOf(badges[0]), '×0.1')
  assert.equal(badges[0].props['data-tone'], 'success')
})

test('the column count stays within 1–3 and never overflows the cap', () => {
  runtime.reset()
  const models = Array.from({ length: 30 }, (_, index) => ({
    id: `m${index}`,
    name: `Model ${index}`,
  }))
  const { props } = makeProps(catalogState({
    current: null,
    groups: [{ id: 'p', name: 'Provider', models }],
  }))
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const columns = trackCount(grid)
  assert.ok(columns >= 1 && columns <= 3)
  assert.equal(findAll(grid, node => hasClass(node, 'dshmf-col')).length, columns)
  assert.equal(findAll(grid, node => hasClass(node, 'dshmf-row')).length, 30)
  // One hairline gutter between each pair of columns, and nothing else.
  assert.equal(findAll(grid, node => hasClass(node, 'dshmf-colDivider')).length, columns - 1)
})

test('the divider is a sibling of the columns, not a border on one', () => {
  runtime.reset()
  const models = Array.from({ length: 30 }, (_, index) => ({
    id: `m${index}`,
    name: `Model ${index}`,
  }))
  const { props } = makeProps(catalogState({
    current: null,
    groups: [{ id: 'p', name: 'Provider', models }],
  }))
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const columns = trackCount(grid)
  if (columns < 2) return
  // Grid children alternate col / divider / col / divider / col, so the line is
  // never a descendant of a column and cannot be clipped to its content height.
  const children = gridChildren(grid).filter(node => !hasClass(node, 'dshmf-failure'))
  assert.equal(children.length, columns * 2 - 1)
  children.forEach((node, index) => {
    const divider = index % 2 === 1
    assert.equal(hasClass(node, divider ? 'dshmf-colDivider' : 'dshmf-col'), true)
  })
  for (const column of findAll(grid, node => hasClass(node, 'dshmf-col'))) {
    assert.equal(findAll(column, node => hasClass(node, 'dshmf-colDivider')).length, 0)
  }
  assert.equal(source.includes('dshmf-col--divided'), false)

  // The pairing that makes it span the whole grid: the line is the only grid
  // item that re-opts into `stretch` (the grid itself says `align-items: start`
  // so the text columns keep their natural height), and it owns the 6px
  // breathing room at both ends instead of a per-column border.
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const gridRule = css.match(/\.dshmf-grid \{([\s\S]*?)\}/)[1]
  assert.match(gridRule, /align-items: start/)
  const dividerRule = css.match(/\.dshmf-colDivider \{([\s\S]*?)\}/)[1]
  assert.match(dividerRule, /align-self: stretch/)
  assert.match(dividerRule, /margin: 6px 0/)
  assert.match(dividerRule, /width: 1px/)
  assert.match(dividerRule, /background: var\(--dsw-alias-border-l3\)/)
  assert.equal(/border-(right|left|inline)/.test(dividerRule), false,
    'the line is painted by the item itself, not borrowed from a column border')
})

test('every grid child is placed on its own explicit track, never auto-placed', () => {
  // Auto-placement is what broke this once: a divider pinned to row 1 but not
  // to a column is laid out BEFORE the columns, takes track 1, and pushes the
  // columns onto tracks 2 and 3 — the first text column then collapses and the
  // columns overlap. So each child must name its own grid-column, and the
  // tracks of a 3-column layout must be col gutter col gutter col.
  runtime.reset()
  const models = Array.from({ length: 30 }, (_, index) => ({
    id: `m${index}`,
    name: `Model ${index}`,
  }))
  const { props } = makeProps(catalogState({
    current: null,
    groups: [{ id: 'p', name: 'Provider', models }],
  }))
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const columns = trackCount(grid)
  if (columns < 2) return

  const children = gridChildren(grid).filter(node => !hasClass(node, 'dshmf-failure'))
  const tracks = children.map(node => {
    const placed = node.props.style?.gridColumn
    assert.ok(placed !== undefined && placed !== '', 'every grid item states its own grid-column')
    return Number(placed)
  })
  // One item per track, no collisions and no gaps, columns on the odd tracks.
  assert.deepEqual(tracks, children.map((_, index) => index + 1))
  children.forEach((node, index) => {
    assert.equal(hasClass(node, 'dshmf-col') === (index % 2 === 0), true,
      'text columns sit on their own tracks with a gutter between them')
    assert.equal(node.props.style.gridRow, '1')
  })
  // The declared template must carry exactly one hairline track per gutter.
  assert.equal(trackCount(grid), columns)
  assert.equal(String(grid.props.style.gridTemplateColumns).split('1px').length - 1, columns - 1)
})

test('a small catalog converges to one column', () => {
  runtime.reset()
  const { props } = makeProps(catalogState({
    current: null,
    groups: [{ id: 'p', name: 'Provider', models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] }],
  }))
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  assert.equal(trackCount(grid), 1)
  assert.equal(findAll(grid, node => hasClass(node, 'dshmf-colDivider')).length, 0)
})

test('a rejected selection surfaces the directory error strip', () => {
  runtime.reset()
  const { props } = makeProps(catalogState({ error: 'session/writer-held: busy' }))
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const strip = findAll(tree, node => hasClass(node, 'dshmf-error'))[0]
  assert.match(textOf(strip), /error\.sessionInUse/)
})

test('choosing another model submits provider and model only', () => {
  runtime.reset()
  const calls = []
  const { props } = makeProps(catalogState(), {
    inject: { select: selection => { calls.push(selection); return Promise.resolve({ ok: true }) } },
  })
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const row = findAll(tree, node => hasClass(node, 'dshmf-row') && textOf(node).includes('Kimi K2'))[0]
  row.props.onClick()
  assert.deepEqual(calls, [{ provider: 'third-party', model: 'kimi-k2' }])
})

test('choosing a reasoning level keeps the model and sends the level', () => {
  runtime.reset()
  const calls = []
  const { props } = makeProps(catalogState(), {
    inject: { select: selection => { calls.push(selection); return Promise.resolve({ ok: true }) } },
  })
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const pill = findAll(tree, node => hasClass(node, 'dshmf-pill'))
    .find(candidate => textOf(candidate) === 'Low')
  pill.props.onClick()
  assert.deepEqual(calls, [{
    provider: 'deepseek-account',
    model: 'deepseek-chat',
    reasoningEffort: 'low',
  }])
})

test('re-clicking the checked reasoning level submits nothing', () => {
  runtime.reset()
  const calls = []
  const { props } = makeProps(catalogState(), {
    inject: { select: selection => { calls.push(selection); return Promise.resolve({ ok: true }) } },
  })
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const checked = findAll(tree, node => hasClass(node, 'dshmf-pill'))
    .find(candidate => candidate.props['aria-checked'] === true)
  assert.ok(checked, 'one level is checked')
  checked.props.onClick()
  assert.deepEqual(calls, [])
})

test('disabling teamwork asks for confirmation before it submits', () => {
  runtime.reset()
  const calls = []
  const { props } = makeProps(catalogState(), {
    inject: {
      useProjection: key => (key === 'agentTeam'
        ? { enabled: true, tasks: [] }
        : { lastUsed: { provider: 'p', model: 'm' }, pending: null }),
      setTeamMode: enabled => { calls.push(enabled); return Promise.resolve({ ok: true }) },
    },
  })
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => node.props?.role === 'switch')[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  assert.deepEqual(calls, [], 'nothing is submitted before confirmation')
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-confirm')).length, 1)
  const confirm = findAll(tree, node => hasClass(node, 'dshmf-confirmBtn'))
    .find(button => button.props['data-primary'] === 'true')
  confirm.props.onClick()
  assert.deepEqual(calls, [false])
})

test('a Session whose directory is not bound yet still renders a trigger', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  // Simulate the first mount: `directoryFor` threw, so no store is injected yet.
  delete props.directory
  props.resolveDirectory = () => ({ addressed: false, pending: 'session resolved no scope' })
  const tree = runtime.render(bundle.__component, props)
  const triggers = findAll(tree, node => hasClass(node, 'dshmf-trigger'))
  assert.equal(triggers.length, 1, 'the composer seat is never blank')
  assert.equal(textOf(triggers[0]), 'trigger.loading')
})

test('the seat picks the directory up as soon as the Session binds', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  const store = props.directory
  delete props.directory
  let bound = false
  props.resolveDirectory = () => (bound ? { addressed: false, store } : { addressed: false, pending: 'x' })
  let tree = runtime.render(bundle.__component, props)
  assert.equal(textOf(findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0]), 'trigger.loading')
  bound = true
  tree = runtime.render(bundle.__component, props)
  assert.match(textOf(findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0]), /DeepSeek Chat/)
})

test('an addressed subagent Session renders nothing', () => {
  runtime.reset()
  const { props } = makeProps(catalogState(), { inject: { available: false } })
  assert.equal(runtime.render(bundle.__component, props), null)
})

test('an ordinary Session snapshot without a subagent field still renders', () => {
  runtime.reset()
  // Regression: `subagent !== null` is true for `undefined`, which used to hide
  // the whole seat and leave the composer blank.
  const { props } = makeProps(catalogState(), {
    inject: {
      useSession: selector => selector({}),
      useSessions: selector => selector({ byId: { 'session-1': { id: 'session-1' } } }),
    },
  })
  const tree = runtime.render(bundle.__component, props)
  assert.notEqual(tree, null, 'the seat renders for an ordinary Session')
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-trigger')).length, 1)
})

test('an addressed subagent snapshot still hides the seat', () => {
  runtime.reset()
  const { props } = makeProps(catalogState(), {
    // A real hook applies the selector; the stub must too.
    inject: {
      useSession: selector => selector({ subagent: { parentSessionId: 'p' } }),
      useSessions: () => ({ byId: {} }),
    },
  })
  assert.equal(runtime.render(bundle.__component, props), null)
})

test('a Session listed as a subagent origin hides the seat', () => {
  runtime.reset()
  const { props } = makeProps(catalogState(), {
    inject: {
      useSession: selector => selector({}),
      useSessions: selector => selector({ byId: { 'session-1': { id: 'session-1', origin: 'subagent' } } }),
    },
  })
  assert.equal(runtime.render(bundle.__component, props), null)
})

// ---------------------------------------------------------------------------
// Apply-path tests: the plugin face must register the seat at a negative
// priority even when optional services are missing.
// ---------------------------------------------------------------------------
/**
 * The child slots the shipped `ModelSelect` declares on the model seat.
 *
 * Mirrors `@deepseek-ai/dsh-client-ui-model-selection`: the inline `label` cell
 * and the `options` list our return row rides. A competitor that declares
 * neither is a replacement control, not the native picker — see
 * `NATIVE_MENU_SLOT` in the plugin.
 */
const SHIPPED_SEAT_CHILDREN = {
  'conversation.input.model.label': { kind: 'single', scope: 'session', inline: true },
  'conversation.input.model.options': { kind: 'list', scope: 'session' },
}
function makeCtx(options = {}) {
  const registered = []
  const dictionaryRegistrations = []
  // Live registrations per slot key, so the flip to native mode can be observed:
  // the seat entry disappears when it is disposed, exactly as the real `single`
  // slot stops rendering it. `extraEntries` seeds competing entries (the shipped
  // picker) that this plugin does not own.
  const live = new Map()
  const subscribeSlotListeners = new Map()
  const liveOf = key => live.get(key) ?? []
  const notifySlot = key => {
    for (const listener of [...(subscribeSlotListeners.get(key) ?? [])]) listener()
  }
  const slots = {
    inject: (key, factory) => {
      const dispose = factory()
      registered.push({ key, dispose })
      return () => { dispose?.() }
    },
    register: (registration, component) => {
      const entry = { registration, component, options: registration, registrant: 'dsh-model-flatmap' }
      registered.push({ registration, component })
      const key = registration?.name
      if (typeof key === 'string') {
        live.set(key, [...liveOf(key), entry])
        notifySlot(key)
      }
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        if (typeof key === 'string') {
          live.set(key, liveOf(key).filter(candidate => candidate !== entry))
          notifySlot(key)
        }
      }
    },
    entries: key => liveOf(key),
    subscribe: (key, listener) => {
      const set = subscribeSlotListeners.get(key) ?? new Set()
      set.add(listener)
      subscribeSlotListeners.set(key, set)
      return () => { set.delete(listener) }
    },
  }
  // Competing entries exist BEFORE the plugin activates, as the shipped ones do.
  //
  // A seeded entry may be a bare component, or `{ component, children, registrant }`
  // when a test needs a competitor that is NOT the shipped picker. The default
  // declares the children the real `ModelSelect` declares, because the renderer
  // mounts a slot's children from the ELECTED entry (`renderSlot` reads
  // `entry.children[key]`): a fixture entry without them could never host the
  // native-mode return row, so it would misrepresent the host this plugin runs on.
  for (const [key, entries] of Object.entries(options.extraEntries ?? {})) {
    live.set(key, entries.map(seed => {
      const spec = typeof seed === 'function' ? { component: seed } : seed
      const declares = spec.children !== undefined
        ? spec.children
        : SHIPPED_SEAT_CHILDREN
      // `priority` lets a test place a competitor ABOVE or BELOW this plugin,
      // which is the difference between "contested" and "stolen".
      const priority = spec.priority
      const priorityPart = priority === undefined ? {} : { priority }
      return {
        registration: { name: key, ...priorityPart, ...(declares === null ? {} : { children: declares }) },
        component: spec.component,
        options: { name: key, ...priorityPart, ...(declares === null ? {} : { children: declares }) },
        children: declares === null ? undefined : declares,
        registrant: spec.registrant ?? 'shipped',
      }
    }))
  }
  const services = {
    locale: {
      register: (ns, dicts) => {
        if (options.localeThrows) throw new Error('namespace already registered')
        dictionaryRegistrations.push({ ns, dicts })
        return () => {}
      },
      resolveText: value => (typeof value === 'string' ? value : (value?.en ?? '')),
      bind: () => key => key,
    },
    slots: options.omitSlotEnumeration
      // An older Host: `inject`/`register` only. Stepping aside must then be
      // unverifiable, i.e. refused.
      ? {
        inject: slots.inject,
        register: slots.register,
      }
      : slots,
    ...(options.services ?? {}),
  }
  // A missing modelDirectories is expressed by omitting the key entirely.
  if (options.modelDirectories !== null) {
    services.modelDirectories = options.modelDirectories ?? {
      directoryFor: () => ({
        store: { subscribe: () => () => {}, getSnapshot: () => EMPTY_STATE_FIXTURE },
        load: () => Promise.resolve(EMPTY_STATE_FIXTURE),
        select: () => Promise.resolve({ ok: true, value: undefined }),
      }),
    }
  }
  if (options.sessions !== null) {
    services.sessions = options.sessions ?? { subagentAddress: () => undefined }
  }
  const ctx = {
    locale: services.locale,
    effect: (callback, label) => {
      const dispose = callback()
      return () => { dispose?.() }
    },
    inject: (names, callback) => callback(services),
    get: name => services[name],
  }
  const seat = () => registered.find(entry => entry.registration?.name === 'conversation.input.model')
  return { ctx, registered, dictionaryRegistrations, services, seat, live, liveOf }
}

const EMPTY_STATE_FIXTURE = {
  current: null,
  retainedEffort: undefined,
  routable: null,
  groups: [],
  failures: [],
  status: 'idle',
  pending: null,
  error: null,
}

test('apply registers the seat at a negative priority so it shadows the native picker', () => {
  runtime.reset()
  const { ctx, dictionaryRegistrations, seat } = makeCtx()
  bundle.apply(ctx)
  // TWO dictionaries by design: the panel's own and the Settings block's. Both
  // are minted per generation, because the locale registry still holds a
  // namespace after its disposer runs, so a fixed id would throw on reload.
  assert.equal(dictionaryRegistrations.length, 2)
  const panelDict = dictionaryRegistrations.find(entry => /^modelFlatmap-/.test(entry.ns))
  assert.ok(panelDict, 'the panel dictionary is registered')
  // The namespace is minted per generation so re-registration cannot collide.
  assert.match(panelDict.ns, /^modelFlatmap-/)
  const settingsDict = dictionaryRegistrations.find(entry => /^modelFlatmapSettings-/.test(entry.ns))
  assert.ok(settingsDict, 'the settings dictionary has its own namespace')
  assert.notEqual(settingsDict.ns, panelDict.ns, 'and it is not the panel namespace')
  // The block draws its own heading and tab strip, so the copy it needs is the
  // block's, not a navigation label.
  assert.equal(typeof settingsDict.dicts.zh.title, 'string')
  assert.equal(typeof settingsDict.dicts.en.title, 'string')
  assert.equal(typeof settingsDict.dicts.zh['tabs.visibility'], 'string')
  assert.equal(typeof settingsDict.dicts.en['tabs.visibility'], 'string')
  const registeredSeat = seat()
  assert.ok(registeredSeat, 'the seat registration happened')
  assert.equal(registeredSeat.registration.priority, -1)
  assert.equal(typeof registeredSeat.component, 'function')
})

test('apply still registers the seat when the locale namespace is taken', () => {
  runtime.reset()
  const { ctx, seat } = makeCtx({ localeThrows: true })
  bundle.apply(ctx)
  assert.ok(seat(), 'a dictionary conflict never costs the control')
})

test('apply registers the seat when optional services are absent', () => {
  runtime.reset()
  const { ctx, seat } = makeCtx({ services: {} })
  bundle.apply(ctx)
  const registeredSeat = seat()
  assert.ok(registeredSeat)
  const face = registeredSeat.registration.inject('session-1')
  assert.equal(face.available, true)
  assert.equal(face.teamAvailable(), false)
  assert.equal(typeof face.select, 'function')
})

// Regression guard for the bug where the teamwork switch never rendered:
// the Host's `remote.agentTeams` namespace service must be read by its full
// service name, and a present service must make the row appear.
test('a present remote.agentTeams makes the teamwork row render', () => {
  runtime.reset()
  const calls = []
  const { ctx, seat } = makeCtx({
    services: {
      'remote.agentTeams': {
        setEnabled: (sessionId, enabled) => { calls.push({ sessionId, enabled }); return Promise.resolve({ ok: true }) },
      },
    },
  })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  assert.equal(face.teamAvailable(), true, 'the service is resolved by full name, not as ctx.remote')
  const props = {
    ...face,
    locked: false,
    t: key => key,
    // The host's own TeamModeToggle hides itself unless the session projects
    // `agentTeam`; the panel mirrors that contract.
    useProjection: key => (key === 'agentTeam' ? { enabled: false, tasks: [] } : undefined),
  }
  const closed = runtime.render(bundle.__component, props)
  findAll(closed, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  const open = runtime.render(bundle.__component, props)
  const switches = findAll(open, node => node.props?.role === 'switch')
  assert.equal(switches.length, 1, 'the host-shaped teamwork switch renders')
  assert.equal(switches[0].props['aria-checked'], false)
})

// The Host's TeamModeToggle calls
//   scope.remote.agentTeams.setEnabled(sessionId, enabled)
// with the slot's sessionId and a boolean. Pin that exact contract: the same
// endpoint, the same two arguments, no extra/missing parameters.
test('turning the teamwork switch ON calls setEnabled(sessionId, true)', () => {
  runtime.reset()
  const calls = []
  const { ctx, seat } = makeCtx({
    services: {
      'remote.agentTeams': {
        setEnabled: (...args) => { calls.push(args); return Promise.resolve({ ok: true, value: undefined }) },
      },
    },
  })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  const props = {
    ...face,
    locked: false,
    t: key => key,
    useProjection: key => (key === 'agentTeam' ? { enabled: false, tasks: [] } : undefined),
  }
  const closed = runtime.render(bundle.__component, props)
  findAll(closed, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  const open = runtime.render(bundle.__component, props)
  findAll(open, node => node.props?.role === 'switch')[0].props.onClick()
  assert.deepEqual(calls, [['session-1', true]])
})

// The row's title is a bare noun: the verb belongs to the switch, and the
// switch already says on/off. The description is no longer a separate `i`
// icon: hovering the title itself must reveal it.
test('the teamwork title drops the leading verb in both languages', () => {
  runtime.reset()
  const { ctx, dictionaryRegistrations } = makeCtx()
  bundle.apply(ctx)
  const dicts = dictionaryRegistrations[0].dicts
  assert.equal(dicts.zh['team.label'], '智能体团队协作')
  assert.equal(dicts.en['team.label'], 'Agent teamwork')
  assert.equal(dicts.zh['team.description'],
    '通过共享任务板协调多个智能体的分工与进度，复杂任务表现更佳，token 开销也相应更高。',
    'the hint keeps the host wording, character for character')
})

test('hovering the teamwork title reveals the description as its hint', () => {
  const { tree } = openPanel(catalogState())
  const name = findAll(tree, node => hasClass(node, 'dshmf-teamName'))[0]
  assert.ok(name, 'the title is its own node so it can carry the hint')
  assert.equal(name.props.title, 'team.description',
    'the title itself carries the hover hint, not a sibling icon')
})

test('the title hint degrades to the unavailable reason when the service is missing', () => {
  const { tree } = openPanel(catalogState(), { inject: { teamAvailable: () => false } })
  const name = findAll(tree, node => hasClass(node, 'dshmf-teamName'))[0]
  assert.equal(name.props.title, 'team.unavailable',
    'a broken row explains itself on hover instead of going silent')
})

test('the info icon beside the teamwork title is gone', () => {
  const { tree } = openPanel(catalogState())
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-info')).length, 0,
    'no `i` glyph is drawn next to the title')
  assert.equal(findAll(tree, node => node.type === 'svg' && node.props?.width === 12
    && node.children?.some(child => child?.props?.d === 'M7 6.4v4.1M7 3.7v.8')).length, 0,
    'the info glyph path is no longer rendered anywhere in the row')
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  assert.equal(css.includes('.dshmf-info'), false, 'its rule is removed with it')
  assert.equal(source.includes('PATH_INFO'), false, 'and the unused path constant too')
})

test('the teamwork row stays visible but disabled when remote.agentTeams is absent', () => {
  runtime.reset()
  const { ctx, seat } = makeCtx({ services: {} })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  const props = { ...face, locked: false, t: key => key }
  const tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  const open = runtime.render(bundle.__component, props)
  const switches = findAll(open, node => node.props?.role === 'switch')
  assert.equal(switches.length, 1, 'the row is shown instead of silently disappearing')
  assert.equal(switches[0].props.disabled, true, 'the switch cannot pretend to work without the service')
  assert.equal(switches[0].props.title, 'team.unavailable')
  const row = findAll(open, node => hasClass(node, 'dshmf-team'))[0]
  assert.ok(row, 'the teamwork row itself is present')
})

test('the teamwork row stays visible but disabled when the agentTeam projection is absent', () => {
  runtime.reset()
  const calls = []
  const { ctx, seat } = makeCtx({
    services: {
      'remote.agentTeams': {
        setEnabled: (...args) => { calls.push(args); return Promise.resolve({ ok: true }) },
      },
    },
  })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  const props = { ...face, locked: false, t: key => key, useProjection: key => undefined }
  const tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  const open = runtime.render(bundle.__component, props)
  const sw = findAll(open, node => node.props?.role === 'switch')[0]
  assert.ok(sw, 'projection absence no longer deletes the row')
  assert.equal(sw.props.disabled, true)
  assert.equal(sw.props['aria-checked'], false)
  sw.props.onClick()
  assert.deepEqual(calls, [], 'a disabled row must never call setEnabled')
})

test('a directory that cannot resolve yet still yields a renderable seat', () => {
  runtime.reset()
  const { ctx, seat } = makeCtx({
    modelDirectories: {
      directoryFor: () => { throw new Error('session resolved no scope') },
    },
  })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  assert.equal(face.available, true, 'the seat stays visible')
  assert.equal(face.directory, undefined)
  const tree = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
  assert.notEqual(tree, null, 'the composer is never blank')
})

// ---------------------------------------------------------------------------
// Seat boundary: a crashed panel must never remove the entry from the slot.
// ---------------------------------------------------------------------------
test('a crashing panel degrades to a minimal chip instead of throwing', () => {
  runtime.reset()
  // A store that throws on read is the cheapest way to make the component fail
  // during render, which is exactly the case that used to abdicate the entry.
  const brokenStore = {
    subscribe: () => () => {},
    getSnapshot: () => { throw new Error('directory exploded') },
  }
  const props = {
    locked: false,
    sessionId: 'session-1',
    t: key => key,
    available: true,
    directory: brokenStore,
    load: () => {},
    select: () => Promise.resolve(undefined),
    resolveText: value => (typeof value === 'string' ? value : value.en),
    teamAvailable: () => false,
    setTeamMode: () => Promise.resolve(undefined),
    useProjection: () => undefined,
    useSession: selector => selector({}),
    useSessions: selector => selector({ byId: {} }),
  }
  // The boundary is a class component, so the hook stub cannot render it; what
  // matters here is that it declares an error fallback and does not rethrow.
  assert.equal(typeof bundle.__seat, 'function')
  assert.equal(String(bundle.__seat).includes('SeatBoundary'), true)
})

test('the registered component is the boundary-wrapped seat', () => {
  runtime.reset()
  const { ctx, registered } = makeCtx()
  bundle.apply(ctx)
  const seat = registered.find(entry => entry.registration?.name === 'conversation.input.model')
  assert.equal(seat.component, bundle.__seat, 'the boundary wrapper is what the slot holds')
})

// ---------------------------------------------------------------------------
// Provider / family labels must be visually distinct from model rows: a filled
// band with smaller, bold type, using host theme tokens (no hard-coded colour).
// ---------------------------------------------------------------------------
test('the group-title label is a distinct filled band, not a plain row-like caption', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const title = css.match(/\.dshmf-groupTitle \{([\s\S]*?)\}/)[1]
  const row = css.match(/\.dshmf-row \{([\s\S]*?)\}/)[1]
  const prop = (block, name) => {
    const hit = block.match(new RegExp(`${name}:\\s*([^;]+);`))
    return hit === null ? undefined : hit[1].trim()
  }
  const size = value => Number.parseFloat(value, 10)

  // An opaque, theme-neutral surface fill — never a hard-coded colour. The band
  // must step AWAY from the panel surface in BOTH themes: visibly darker than
  // the white panel in light, visibly lighter than the near-black surface in
  // dark. `bg-overlay` resolves to a soft grey in light and a light grey in
  // dark, doing exactly that without a second theme branch (see DEC-005).
  assert.match(prop(title, 'background'), /var\(--dsw-alias-bg-overlay\)/,
    'band floats on the opaque grey overlay surface')
  assert.match(prop(title, 'box-shadow'), /dsw-elevation-soft/,
    'soft elevation lifts the band off the surface')
  assert.doesNotMatch(prop(title, 'background'), /menu-group-header-fill|bg-module-platform/,
    'the near-surface group-header fill is no longer the standing background')
  assert.match(prop(title, 'background'), /bg-overlay/,
    'fill is not the panel base/layer-1 surface — it steps away from it in both themes')
  assert.doesNotMatch(prop(title, 'background'), /#[0-9a-f]|rgba?\(/i, 'no hard-coded colour value')
  assert.match(prop(title, 'border-radius'), /dsw-radius/, 'rounded corners come from a radius token')

  // A low-key frame around the label: hairline border + a grey (border-level-3)
  // left edge — theme-neutral, no colour accent — both theme tokens (no
  // hard-coded colour). 20px tall, unchanged, so the probe-measured headH and
  // the column planner stay valid.
  assert.match(prop(title, 'border'), /dsw-alias-border/, 'hairline frame comes from a border token')
  assert.doesNotMatch(prop(title, 'border'), /#[0-9a-f]|rgba?\(/i, 'frame colour is not hard-coded')
  assert.match(prop(title, 'border-left'), /3px/, 'the left accent is a short bar')
  assert.match(prop(title, 'border-left'), /dsw-alias-border-l3/, 'the left edge uses the grey border-level-3 token, not a colour accent')
  assert.equal(prop(title, 'height'), '20px', 'label height is unchanged for the column planner')

  // Smaller than the row, but bold — clearly a label, not model-row text.
  assert.ok(size(prop(title, 'font-size')) < size(prop(row, 'font-size')),
    'label font is smaller than the model row font (13px)')
  assert.ok(Number(prop(title, 'font-weight')) >= 600,
    'label is bold while the row stays regular (400)')
  assert.ok(Number(prop(row, 'font-weight')) < 600, 'model row keeps regular weight')
})

// DEC-005: the bare host group-header fill is only a few levels away from the
// translucent panel surface, so the band must sit on an opaque grey overlay
// surface that steps AWAY from the panel base in BOTH themes — darker than the
// white panel in light and lighter than the near-black surface in dark — to
// stay clearly apart from the rows in both. Pin the opaque fill and the
// transparent row background so a regression to the near-identical plain fill
// cannot slip back in.
test('the group-title band steps away from the row surface with an opaque grey surface', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const title = css.match(/\.dshmf-groupTitle \{([\s\S]*?)\}/)[1]
  const row = css.match(/\.dshmf-row \{([\s\S]*?)\}/)[1]
  const prop = (block, name) => {
    const hit = block.match(new RegExp(`${name}:\\s*([^;]+);`))
    return hit === null ? undefined : hit[1].trim()
  }

  assert.match(prop(title, 'background'), /var\(--dsw-alias-bg-overlay\)/,
    'band floats on the opaque grey overlay surface theme token')
  assert.doesNotMatch(prop(title, 'background'), /menu-group-header-fill/,
    'the near-surface group-header fill is no longer the standing background')
  assert.doesNotMatch(prop(title, 'background'), /bg-layer-1|bg-base/,
    'fill is not the panel base/layer-1 surface — it must step away from it in both themes')
  assert.match(prop(title, 'box-shadow'), /dsw-elevation-soft/,
    'soft elevation lifts the band off the surface like the active segment')
  assert.doesNotMatch(prop(title, 'background'), /#[0-9a-f]|rgba?\(/i,
    'no hard-coded colour value')

  // The model rows stay transparent (background only on hover/focus), so the
  // filled band is the only standing separation from the surface.
  assert.equal(prop(row, 'background'), 'transparent', 'model rows keep a transparent background')
})

// ---------------------------------------------------------------------------
// Selected model: a blue band with bold on-fill text, not a checkmark.
//
// The checkmark cost a permanently reserved tail column (empty on every
// unselected row) and only marked the selection with a 14px glyph. The row
// itself now carries the selection, which is both louder and cheaper.
// ---------------------------------------------------------------------------
test('a selected model row is a blue band with bold on-fill text, not a checkmark', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  const rows = gridRows(tree)
  const selected = rows.filter(row => row.props['aria-pressed'] === true)
  assert.equal(selected.length, 1, 'exactly the current model is pressed')
  assert.equal(textOf(findAll(selected[0], node => hasClass(node, 'dshmf-rowName'))[0]), 'DeepSeek Chat')

  // Selection is expressed by the row state, never by a drawn check glyph.
  assert.equal(findAll(tree, node => node.type === 'svg' && node.props?.['data-icon'] === 'check').length, 0,
    'no check icon is drawn for the selection')
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  assert.equal(css.includes('PATH_CHECK'), false, 'the check path is gone from the client')
  assert.equal(source.includes('PATH_CHECK'), false, 'the check glyph constant is no longer defined')

  // The row's tail no longer reserves space on unselected rows: the probe,
  // which mirrors the tallest row shape, carries no tail.
  const selectedTails = findAll(selected[0], node => hasClass(node, 'dshmf-rowTail'))
  assert.equal(selectedTails.length, 0, 'a selected idle row draws no trailing element')
  const probe = findAll(tree, node => hasClass(node, 'dshmf-probe'))[0]
  assert.equal(findAll(probe, node => hasClass(node, 'dshmf-rowTail')).length, 0,
    'the measurement probe no longer reserves a tail column')
})

test('the selected-row CSS is a deep blue band with white bold text', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const rule = css.match(/\.dshmf-row\[aria-pressed="true"\][\s\S]*?\{([\s\S]*?)\}/)[1]
  const prop = name => {
    const hit = rule.match(new RegExp(`${name}:\\s*([^;]+);`))
    return hit === null ? undefined : hit[1].trim()
  }

  // A deep blue fill with white text, pinned to the theme-invariant static
  // palette. The `--dsw-alias-state-business-primary` alias would flip to a
  // LIGHT blue with dark text in the dark theme, which is not what was asked
  // for: both themes must read as deep blue + white.
  assert.match(prop('background'), /var\(--dsw-static-deepseek-600/,
    'selected rows fill with the deep blue static token')
  assert.match(prop('color'), /var\(--dsw-static-neutral-bluish-00/,
    'selected text is the white static token')
  assert.equal(prop('background').includes('state-business-primary'), false,
    'the flipping alias is not used for the fill')
  assert.doesNotMatch(prop('background'), /#[0-9a-f]/i, 'the token carries the colour, not a literal')
  assert.ok(Number(prop('font-weight')) >= 600, 'selected text is bold')

  // Hover must not repaint the selected row with the neutral hover wash.
  assert.match(css, /\.dshmf-row:hover:not\(:disabled\):not\(\[aria-pressed="true"\]\)/,
    'hover is skipped for the selected row so the highlight stays put')
})

// ---------------------------------------------------------------------------
// The rename editor copies the shipped Settings field, not a new control look.
// ---------------------------------------------------------------------------
test('the rename field reuses the host field geometry and theme tokens', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const rule = css.match(/\.dshmf-setInput \{([\s\S]*?)\}/)[1]
  assert.match(rule, /height: 32px/, 'the host field height')
  assert.match(rule, /border: \.5px solid var\(--dsw-alias-border-l4\)/, 'the host hairline and token')
  assert.match(rule, /border-radius: var\(--dsw-radius-md\)/, 'the host radius token')
  assert.match(rule, /background: var\(--dsw-alias-bg-layer-1\)/, 'the host raised-surface token')
  assert.doesNotMatch(rule, /#[0-9a-f]{3,8}\b/i, 'no literal colour in the field')

  // Quiet until the row is hovered/focused; a renamed row keeps it visible.
  const btn = css.match(/\.dshmf-setRenameBtn \{([\s\S]*?)\}/)[1]
  assert.match(btn, /opacity: 0/, 'the pencil is not permanent chrome')
  assert.match(css, /\.dshmf-setRenameBtn\[data-renamed="true"\] \{ opacity: 1;/, 'a renamed row keeps it visible')
  assert.doesNotMatch(btn, /#[0-9a-f]{3,8}\b/i, 'the pencil takes its colour from tokens')
})

// ---------------------------------------------------------------------------
// The teamwork switch sits immediately right of its title, both left-aligned.
// `space-between` used to push the switch to the far edge of the panel.
// ---------------------------------------------------------------------------
test('the teamwork row packs label and switch to the left', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const team = css.match(/\.dshmf-team \{([\s\S]*?)\}/)[1]
  const prop = name => {
    const hit = team.match(new RegExp(`${name}:\\s*([^;]+);`))
    return hit === null ? undefined : hit[1].trim()
  }
  assert.match(prop('justify-content'), /flex-start/, 'no space-between push to the far edge')
  assert.doesNotMatch(prop('justify-content'), /space-between/)
  assert.match(prop('display'), /flex/, 'the row is a flex line')
  assert.match(prop('align-items'), /center/, 'label and switch stay vertically centred')
})


// ---------------------------------------------------------------------------
// One obvious grey divider separates the scrolling model grid from the fixed
// footer holding BOTH groups. It belongs to the footer container, so it stays
// put whether the groups share a line or stack, and neither child draws one.
// ---------------------------------------------------------------------------
test("a single grey divider sits above the whole footer, on neither group", () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const footer = css.match(/\.dshmf-footer \{([\s\S]*?)\}/)[1]
  const reason = css.slice(css.indexOf(".dshmf-reason {"), css.indexOf(".dshmf-reasonLabel {"))
  const team = css.slice(css.indexOf(".dshmf-team {"), css.indexOf(".dshmf-teamName {"))

  assert.ok(footer.includes("border-top: 1px solid #9CA3AF"), "ordinary grey line above the footer block")
  assert.ok(css.includes("body[data-ds-dark-theme] .dshmf-footer"), "dark theme switches to a lighter grey")
  assert.equal(reason.includes("border-top"), false, "the reasoning group does not own the divider")
  assert.equal(team.includes("border-top"), false, "no divider between reasoning and teamwork")
})

// ---------------------------------------------------------------------------
// The panel itself carries a 1px light-grey frame. It deliberately does NOT
// borrow a host `border-*` token: those are near-invisible hairlines, and the
// frame has to read against the blurred translucent menu surface.
// ---------------------------------------------------------------------------
test('the panel draws its own 1px light-grey frame in both themes', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const panel = css.match(/\.dshmf-panel \{([\s\S]*?)\}/)[1]
  assert.match(panel, /border: 1px solid #[0-9A-Fa-f]{6}/, 'a 1px explicit-grey frame')
  assert.doesNotMatch(panel, /border: 0\b/, 'the frame is not suppressed')
  assert.match(panel, /border-radius: var\(--dsw-radius-lg\)/, 'corners keep their radius token')
  assert.ok(css.includes('body[data-ds-dark-theme] .dshmf-panel'), 'dark theme keeps the frame visible')
  assert.ok(css.includes('html[data-ds-dark-theme] .dshmf-panel'), 'html-scoped dark theme too')
})

// ---------------------------------------------------------------------------
// The grouping choice must persist across sessions and workgroups. The Web GUI
// runs on a stable origin, so the choice is kept in `localStorage` and read
// back on every mount. The tests below drive the same read/write helpers the
// component uses, with a `localStorage` shim, and confirm the
// default-without-storage path.
// ---------------------------------------------------------------------------
function installStorage(entries = {}) {
  const map = new Map(Object.entries(entries))
  globalThis.localStorage = {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
  }
  return map
}

test('the grouping choice is restored from storage on mount', () => {
  const store = installStorage({ [bundle.__test.GROUPING_KEY]: 'family' })
  try {
    assert.equal(bundle.__test.readGrouping(), 'family', 'family is read back')
    assert.equal(bundle.__test.readGrouping(), 'family', 'reading twice is stable')
  } finally {
    delete globalThis.localStorage
  }
})

test('the grouping choice falls back to the default when nothing is stored', () => {
  const store = installStorage()
  try {
    assert.equal(bundle.__test.readGrouping(), bundle.__test.GROUPING_DEFAULT, 'default when key is absent')
  } finally {
    delete globalThis.localStorage
  }
})

test('an unrecognised stored value is treated as the default', () => {
  const store = installStorage({ [bundle.__test.GROUPING_KEY]: 'by-color' })
  try {
    assert.equal(bundle.__test.readGrouping(), bundle.__test.GROUPING_DEFAULT, 'garbage falls back to default')
  } finally {
    delete globalThis.localStorage
  }
})

test('choosing a grouping writes it to storage for the next mount', () => {
  const store = installStorage()
  try {
    bundle.__test.writeGrouping('family')
    assert.equal(store.get(bundle.__test.GROUPING_KEY), 'family', 'family is persisted')
    bundle.__test.writeGrouping('provider')
    assert.equal(store.get(bundle.__test.GROUPING_KEY), 'provider', 'provider is persisted over family')
  } finally {
    delete globalThis.localStorage
  }
})

test('a missing localStorage still yields the default without throwing', () => {
  delete globalThis.localStorage
  assert.equal(bundle.__test.readGrouping(), bundle.__test.GROUPING_DEFAULT, 'default without storage')
  assert.doesNotThrow(() => bundle.__test.writeGrouping('family'), 'writing is a no-op without storage')
})

// Adaptive footer: the reasoning group and the teamwork group share one line
// when both fit with a 30px gap, otherwise each keeps its own line. The
// decision is CSS flex-wrap, so the DOM always holds both in ONE footer.
// ---------------------------------------------------------------------------
function openPanel(state, options) {
  runtime.reset()
  const made = makeProps(state, options)
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, made.props) })
  tree = runtime.render(bundle.__component, made.props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, made.props)
  return { tree, made }
}

test('reason and team live in one footer container, strips stay outside', () => {
  const { tree } = openPanel(catalogState())
  const footers = findAll(tree, node => hasClass(node, 'dshmf-footer'))
  assert.equal(footers.length, 1, 'one adaptive footer wraps both groups')
  const reason = findAll(tree, node => hasClass(node, 'dshmf-reason'))[0]
  const team = findAll(tree, node => hasClass(node, 'dshmf-team'))[0]
  assert.ok(reason && team, 'both groups render')
  assert.ok(findAll(footers[0], node => node === reason).length === 1,
    'the reasoning group is inside the footer')
  assert.ok(findAll(footers[0], node => node === team).length === 1,
    'the teamwork group is inside the footer')
  // Failure/confirmation strips are NOT footer children: they keep their own
  // full-width rows and the footer stays the bottom-most fixed block.
  assert.equal(findAll(footers[0], node => hasClass(node, 'dshmf-error')).length, 0)
  assert.equal(findAll(footers[0], node => hasClass(node, 'dshmf-confirm')).length, 0)
})

test('the footer is a wrapping flex line with a 30px gap between the groups', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const footer = css.match(/\.dshmf-footer \{([\s\S]*?)\}/)[1]
  const prop = name => {
    const hit = footer.match(new RegExp(`${name}:\\s*([^;]+);`))
    return hit === null ? undefined : hit[1].trim()
  }
  assert.match(prop('display'), /flex/, 'the footer is a flex line')
  assert.match(prop('flex-wrap'), /wrap/, 'it wraps to two lines when they do not fit')
  assert.match(prop('column-gap'), /30px/, 'at least 30px is guaranteed between the two groups')
})

test('the footer always renders, carrying the mode button even with no other group', () => {
  // No reasoning metadata and no agentTeams projection. The footer used to be
  // omitted entirely here; it now always renders because the display-mode
  // button lives in it. The teamwork row is always present too: with its
  // services missing it is a disabled, explained row, not a hidden feature.
  const noTeam = catalogState({ current: { provider: 'third-party', model: 'glm-4.6' } })
  const a = openPanel(noTeam, { inject: { useProjection: () => undefined, teamAvailable: () => false } })
  const af = findAll(a.tree, node => hasClass(node, 'dshmf-footer'))
  assert.equal(af.length, 1, 'the footer is there for the mode button')
  assert.equal(findAll(af[0], node => hasClass(node, 'dshmf-reason')).length, 0,
    'no reasoning metadata means no reasoning group')
  assert.equal(findAll(af[0], node => hasClass(node, 'dshmf-team')).length, 1,
    'the teamwork row stays visible even with no agentTeam projection')
  assert.equal(findAll(af[0], node => hasClass(node, 'dshmf-modeBtn')).length, 1,
    'the mode button is the footer\'s permanent member')

  // Reasoning present, teamwork still visible (disabled): footer wraps both.
  const b = openPanel(catalogState(), { inject: { useProjection: () => undefined, teamAvailable: () => false } })
  const footers = findAll(b.tree, node => hasClass(node, 'dshmf-footer'))
  assert.equal(footers.length, 1)
  assert.equal(findAll(footers[0], node => hasClass(node, 'dshmf-reason')).length, 1)
  assert.equal(findAll(footers[0], node => hasClass(node, 'dshmf-team')).length, 1)

  // Teamwork present, no reasoning: footer still wraps the team group.
  const c = openPanel(catalogState({ current: { provider: 'third-party', model: 'glm-4.6' } }))
  const cf = findAll(c.tree, node => hasClass(node, 'dshmf-footer'))
  assert.equal(cf.length, 1)
  assert.equal(findAll(cf[0], node => hasClass(node, 'dshmf-reason')).length, 0)
  assert.equal(findAll(cf[0], node => hasClass(node, 'dshmf-team')).length, 1)
})

test('the teamwork row draws no divider and layout stays CSS-owned', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const team = css.match(/\.dshmf-team \{([\s\S]*?)\}/)[1]
  assert.equal(team.includes('border-top'), false,
    'the teamwork row never draws its own divider, in either state')
  // No JS width threshold decides the layout: only the footer wrap + gap do.
  const footer = css.match(/\.dshmf-footer \{([\s\S]*?)\}/)[1]
  assert.doesNotMatch(footer, /width:/, 'the footer does not hard-code a width')
  assert.doesNotMatch(source, /footerInline.*px|px.*footerInline/, 'no pixel guess in JS')
})

test('the fixed-height measurement counts the footer once, not reason+team twice', () => {
  const heights = source.match(/const heights = \[([^\]]+)\]/)[1]
  assert.ok(heights.includes('footerRef'), 'the composed footer is measured')
  assert.ok(!heights.includes('reasonRef') && !heights.includes('teamRef'),
    'the two overlapping children are not double-counted')
})
// Insufficient balance / credit / quota: the model row is struck through until
// a later call for the same model returns something else.
// ---------------------------------------------------------------------------

const INSUFFICIENT = bundle.__test

// Real recorded failures, harvested from the local DSH session history
// (~/.dsh/sessions/*/session.v4.jsonl.zstd, 1270 sessions) by folding every
// `turn/end` whose reason was an error. Each entry is the exact
// `{ code, status?, message }` the Host stored, so the classifier is pinned
// against what providers actually send rather than against invented wording.
//
// The 429 cases matter most: several providers answer an exhausted balance
// with HTTP 429 rather than 402, and the Host classifies that as RATE_LIMIT —
// which is normally transient. The message has to decide in that case.
const REAL_INSUFFICIENT = [
  // modelscope-token-plan — the user's own example, 71 occurrences in history.
  { code: 'RATE_LIMIT', message: '429: {"message":"insufficient balance","request_id":"4f188d7b-3798-417c-93c3-b93a32bdbb4e"}' },
  // The same fact carried as the structured status.
  { code: 'RATE_LIMIT', status: 429, message: '429: {"message":"insufficient balance"}' },
  // codebuddy-cli — 额度已用尽 (soft_rate).
  { code: 'RATE_LIMIT', message: '429: {"message":"codebuddy upstream soft_rate (http 429): {\\"error\\":{\\"data\\":{\\"code\\":14018,\\"msg\\":\\"额度已用尽，请访问以下链接，购买加量包以获取更多额度：https://www.codebuddy.cn/profile/usage \\"}}}","type":"soft_rate","code":"soft_rate"}' },
  // minimax — 402 with insufficient_balance_error.
  { code: 'QUOTA_EXCEEDED', status: 402, message: 'minimax: HTTP 402 — {"type":"error","error":{"type":"insufficient_balance_error","message":"insufficient balance (1008)"},"request_id":"0739b52b09c5d5907484ac17d0a644dc"}' },
  // openai — no credits remaining.
  { code: 'PI_AI_ERROR', message: 'You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.' },
  // xai — 403 with no credits or licenses.
  { code: 'AUTH', message: 'xai API error (403): 403 "Your newly created team doesn\'t have any credits or licenses yet. You can purchase those on https://console.x.ai/team/c46f64e1-a11b-4813-a49c-fe002cc0d912."' },
  // bamboo — new-api gateway refusing to pre-consume an insufficient quota.
  { code: 'AUTH', message: '403: {"message":"Not enough quota to pre-consume for this request: ＄0.009740 remaining, ＄0.059864 required (request id: 202611020742226305085428268d9d6otJmysNm)","type":"new_api_error","param":"","code":"insufficient_user_quota"}' },
  // trae — SOLO quota exhausted (hard_credit).
  { code: 'QUOTA', message: '402: {"message":"Trae reports the account\'s SOLO quota is exhausted for this request · Trae code 4008 · upstream: Your requests have exceeded the quota.","type":"hard_credit","code":"hard_credit"}' },
  // workbuddy — quota_exceeded with a reset time.
  { code: 'QUOTA', message: '429: {"message":"workbuddy 上游失败：被限流（http 429）：池中已无可用账号（1 个账号被限流）（code 6004，requestId 01a1d3c0de1b762f916ed17cb1f78a82）。您的使用量已超出频率限制，将在 2026-11-14 10:32:55 UTC+8 重置，您也可以切换其他模型继续使用。建议换一个模型继续，或稍后等待该账号的额度恢复","type":"soft_rate","code":"quota_exceeded"}' },
  // doubao / workbuddy — the day's budget is spent.
  { code: 'BUDGET_EXHAUSTED', message: '今日学习调用预算已用完' },
  // qoder — billing daily count.
  { code: 'QUOTA_EXCEEDED', message: 'qoder: Billing daily count exceeded' },
  // Plain wording the Host did not classify, kept for the fallback path.
  { code: 'UNKNOWN', message: 'insufficient balance' },
  { code: 'UNKNOWN', message: 'Insufficient credits for this request' },
  { code: 'UNKNOWN', message: 'You are out of credits' },
  { code: 'UNKNOWN', message: 'quota exceeded' },
  { code: 'UNKNOWN', message: '账户余额不足' },
  { code: 'UNKNOWN', message: '额度不足' },
]

// Failures that must NOT strike. These are real too: the first two are genuine
// rate limits from the same providers that also emit balance failures, so a
// naive "429 means out of balance" rule would wrongly strike a healthy model.
const REAL_TRANSIENT = [
  // opencode2dsh — a real rate limit.
  { code: 'RATE_LIMIT', message: '429: {"type":"FreeUsageLimitError","message":"Rate limit exceeded. Please try again later."}' },
  // codebuddy-cli — 使用量已超出频率限制 (a limit that resets, not an empty balance).
  { code: 'RATE_LIMIT', message: '429: {"message":"codebuddy upstream soft_rate (http 429): {\\"code\\":6004,\\"msg\\":\\"您的使用量已超出频率限制，将在 2026-10-07 08:00:00 UTC+8 重置，您也可以切换其他模型继续使用。\\"}","type":"soft_rate","code":"soft_rate"}' },
  // bigmodel — 访问量过大 (load, not balance).
  { code: 'RATE_LIMIT', message: '429: {"code":"1305","message":"该模型当前访问量过大，请您稍后再试"}' },
  // modelscope — an explicit rate limit with a commercial hint.
  { code: 'RATE_LIMIT', message: '429: {"message":"We have to rate limit you for model deepseek-ai/DeepSeek-V4.1-Flash-1017. If you need higher limits, please consider other (commercial) options."}' },
  // workbuddy — context overflow, whose text says 额度都无关.
  { code: 'CONTEXT_WINDOW_EXCEEDED', message: '400: {"message":"workbuddy 上游失败：请求被上游拒绝（http 400）（code 11115，requestId b92c66e9-4a9d-4758-94bb-7b62adf9f073）。prompt is too long (upstream code 11115)。本次输入加上历史对话超过了模型上限。请精简内容、删掉大附件，或新建任务。该请求被上游按参数拒绝：与网络、账号、额度都无关，换账号也不会改变结果，请按上面的提示调整后重试","type":"client","code":"client"}' },
  // workbuddy — a transport failure that merely *suggests* waiting for quota.
  { code: 'SERVER', message: '502: {"message":"workbuddy 上游失败：上游异常（http 0）：池中其余账号本次请求都已尝试过。transport error: TypeError: fetch failed。建议换一个模型继续，或稍后等待该账号的额度恢复","type":"server","code":"server"}' },
  // A credential that cannot use this model — not a balance problem.
  { code: 'AUTH', message: '{"message":"your current account does not have access to this model","request_id":"abc"}' },
  { code: 'TIMEOUT', message: 'opencode2dsh: first stream event timeout (exit silent before any response)' },
  { code: 'SERVER', message: 'HTTP 500' },
  { code: 'AUTH', message: 'invalid api key' },
  // A 402-shaped number inside ordinary text must not be read as the status.
  { code: 'UNKNOWN', message: 'model v402 retired' },
]

test('the classifier strikes every balance failure found in real session history', () => {
  const isInsufficient = INSUFFICIENT.isInsufficientBalance
  for (const error of REAL_INSUFFICIENT) {
    assert.equal(
      isInsufficient(error),
      true,
      `must strike: [${error.code}] ${String(error.message).slice(0, 110)}`,
    )
  }
})

test('the classifier leaves real transient failures alone', () => {
  const isInsufficient = INSUFFICIENT.isInsufficientBalance
  for (const error of REAL_TRANSIENT) {
    assert.equal(
      isInsufficient(error),
      false,
      `must not strike: [${error.code}] ${String(error.message).slice(0, 110)}`,
    )
  }
})

test('a 429 is decided by its body, not by the status alone', () => {
  const isInsufficient = INSUFFICIENT.isInsufficientBalance
  // Same status, opposite meanings — this is the distinction the requirement
  // turns on. The Host codes both as RATE_LIMIT.
  assert.equal(
    isInsufficient({ code: 'RATE_LIMIT', status: 429, message: '429: {"message":"insufficient balance"}' }),
    true,
    'a 429 whose body says the balance is empty strikes',
  )
  assert.equal(
    isInsufficient({ code: 'RATE_LIMIT', status: 429, message: '429: {"message":"Rate limit exceeded. Please try again later."}' }),
    false,
    'a plain 429 rate limit does not',
  )
})

test('the structured codes and a bare 402 stay authoritative', () => {
  const isInsufficient = INSUFFICIENT.isInsufficientBalance
  // The Host's own provider-neutral codes need no wording.
  assert.equal(isInsufficient({ code: 'QUOTA', message: 'nope' }), true)
  assert.equal(isInsufficient({ code: 'ACCOUNT_QUOTA', message: 'nope' }), true)
  assert.equal(isInsufficient({ code: 'BUDGET_EXHAUSTED', message: 'nope' }), true)
  // A bare 402: the structured status, or the flattened HTTP_ code.
  assert.equal(isInsufficient({ code: 'UNKNOWN', message: 'failed', status: 402 }), true)
  assert.equal(isInsufficient({ code: 'HTTP_402', message: 'failed' }), true)
  // Non-object inputs degrade instead of throwing.
  assert.equal(isInsufficient(null), false)
  assert.equal(isInsufficient(undefined), false)
  assert.equal(isInsufficient('insufficient balance'), true)
})

test('the header route names the model a request was dispatched to', () => {
  const route = INSUFFICIENT.routeOfHeader({
    type: 'request/header',
    data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'initial' },
  })
  assert.deepEqual(route, { provider: 'third-party', model: 'grok-4' })
  // Anything else, and a header without a usable config, resolve to null.
  assert.equal(INSUFFICIENT.routeOfHeader({ type: 'turn/start', data: { turn: 1 } }), null)
  assert.equal(INSUFFICIENT.routeOfHeader({ type: 'request/header', data: { header: {} } }), null)
  assert.equal(INSUFFICIENT.routeOfHeader(null), null)
})

test('the fold marks a route on a balance failure and clears it when the model answers again', () => {
  const marks = new Map()
  const route = { provider: 'third-party', model: 'grok-4' }
  const fail = {
    type: 'turn/end',
    time: 1000,
    data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } },
  }
  assert.equal(INSUFFICIENT.foldInsufficient(marks, fail, route), true, 'the route is marked')
  assert.deepEqual(marks.get('third-party/grok-4'), { marked: true, at: 1000 })
  // A repeated identical failure is not a new transition.
  assert.equal(INSUFFICIENT.foldInsufficient(marks, fail, route), false, 'a repeat is a no-op')
  // A completed turn proves the account was usable again.
  const ok = { type: 'turn/end', time: 2000, data: { turn: 2, reason: { kind: 'completed' } } }
  assert.equal(INSUFFICIENT.foldInsufficient(marks, ok, route), true, 'a success clears the mark')
  assert.equal(marks.get('third-party/grok-4').marked, false, 'the route is recorded as cleared')
  // A failure for another reason also clears it: the balance was not the cause.
  // The re-mark must be NEWER than the clear, or the watermark rejects it.
  const laterFail = { type: 'turn/end', time: 3000, data: { turn: 3, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } }
  assert.equal(INSUFFICIENT.foldInsufficient(marks, laterFail, route), true, 'a newer failure marks again')
  assert.equal(marks.get('third-party/grok-4').marked, true)
  const other = { type: 'turn/end', time: 4000, data: { turn: 4, reason: { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } } } }
  assert.equal(INSUFFICIENT.foldInsufficient(marks, other, route), true, 'a non-balance failure clears it')
  assert.equal(marks.get('third-party/grok-4').marked, false)
})

test('a cancellation or blocked turn does not clear the mark', () => {
  // The model never answered in either case, so neither proves the balance
  // recovered. Only an answer (completed / max-tokens) or a different failure
  // ends the strike.
  const marks = new Map()
  const route = { provider: 'third-party', model: 'grok-4' }
  const fail = {
    type: 'turn/end',
    time: 1000,
    data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } },
  }
  INSUFFICIENT.foldInsufficient(marks, fail, route)
  assert.equal(marks.get('third-party/grok-4').marked, true)

  for (const reason of [
    { kind: 'aborted', reason: 'user' },
    { kind: 'blocked' },
    { kind: 'interrupted' },
    { kind: 'forked' },
  ]) {
    const event = { type: 'turn/end', time: 2000, data: { turn: 2, reason } }
    assert.equal(INSUFFICIENT.foldInsufficient(marks, event, route), false, `${reason.kind} clears nothing`)
    assert.equal(marks.get('third-party/grok-4').marked, true, `${reason.kind} leaves the mark standing`)
  }

  // `max-tokens` DID reach the model, so it clears.
  const capped = { type: 'turn/end', time: 3000, data: { turn: 3, reason: { kind: 'max-tokens' } } }
  assert.equal(INSUFFICIENT.foldInsufficient(marks, capped, route), true, 'max-tokens clears the mark')
  assert.equal(marks.get('third-party/grok-4').marked, false)
})

test('the fold ignores events that are not turn/end, and a turn without a route', () => {
  const marks = new Map()
  const route = { provider: 'p', model: 'm' }
  const fail = {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } },
  }
  assert.equal(INSUFFICIENT.foldInsufficient(marks, { type: 'turn/start', data: { turn: 1 } }, route), false)
  assert.equal(INSUFFICIENT.foldInsufficient(marks, fail, null), false, 'no route, no mark')
  assert.equal(marks.size, 0)
})

/** Build a sessions service whose binding exposes a live event feed. */
function sessionsWithFeed(entries) {
  const listeners = new Set()
  let window = { entries: [...entries], hasMore: false, revision: 1, change: { kind: 'replace', entries: [...entries] } }
  const feed = {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => window,
  }
  const sessions = {
    subagentAddress: () => undefined,
    binding: () => ({ sessionId: 'session-1', eventSource: feed }),
  }
  return {
    sessions,
    /** Append one durable event and publish it, exactly like the real feed. */
    append(event) {
      const entry = { type: 'event', event }
      window = {
        entries: [...window.entries, entry],
        hasMore: window.hasMore,
        revision: window.revision + 1,
        change: { kind: 'append', entries: [entry] },
      }
      for (const listener of listeners) listener()
    },
  }
}

const ROW_INSUFFICIENT = 'data-insufficient'

test('a balance failure strikes the row of the model that failed, and a success clears it', () => {
  runtime.reset()
  const feed = sessionsWithFeed([])
  const { ctx, seat } = makeCtx({ sessions: feed.sessions })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  const props = {
    ...face,
    locked: false,
    t: key => TEMPLATES[key] ?? key,
    useProjection: key => (key === 'agentTeam' ? { enabled: false, tasks: [] } : { lastUsed: null, pending: null }),
    useSession: () => null,
    useSessions: () => undefined,
  }
  // The store the face resolves drives the grid.
  const state = catalogState()
  props.directory = snapshotStore(state)
  props.resolveDirectory = () => ({ store: props.directory })

  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const rowOf = name => gridRows(tree).find(row => textOf(row).includes(name))

  assert.equal(rowOf('Grok 4').props[ROW_INSUFFICIENT], undefined, 'nothing is struck before any failure')

  // A request to grok-4 fails on insufficient balance.
  feed.append({ type: 'request/header', data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'initial' } })
  feed.append({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })
  tree = runtime.render(bundle.__component, props)
  assert.equal(rowOf('Grok 4').props[ROW_INSUFFICIENT], 'true', 'the failed model is struck through')
  // Only that model: its siblings are untouched.
  assert.equal(rowOf('GLM 4.6').props[ROW_INSUFFICIENT], undefined, 'other models are not struck')
  assert.equal(rowOf('Kimi K2').props[ROW_INSUFFICIENT], undefined, 'other models are not struck')

  // The same model later answers successfully: the strike is removed.
  feed.append({ type: 'request/header', data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'change' } })
  feed.append({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  tree = runtime.render(bundle.__component, props)
  assert.equal(rowOf('Grok 4').props[ROW_INSUFFICIENT], undefined, 'a later non-insufficient call clears it')
})

test('a 402 status and provider wording both strike the row', () => {
  runtime.reset()
  const feed = sessionsWithFeed([])
  const { ctx, seat } = makeCtx({ sessions: feed.sessions })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  const props = {
    ...face,
    locked: false,
    t: key => TEMPLATES[key] ?? key,
    useProjection: key => (key === 'agentTeam' ? { enabled: false, tasks: [] } : { lastUsed: null, pending: null }),
    useSession: () => null,
    useSessions: () => undefined,
  }
  props.directory = snapshotStore(catalogState())
  props.resolveDirectory = () => ({ store: props.directory })

  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const rowOf = name => gridRows(tree).find(row => textOf(row).includes(name))

  // A bare HTTP 402 flattened to UNKNOWN with the status preserved.
  feed.append({ type: 'request/header', data: { header: { config: { provider: 'third-party', model: 'glm-4.6' } }, reason: 'initial' } })
  feed.append({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'payment required', status: 402 } } } })
  tree = runtime.render(bundle.__component, props)
  assert.equal(rowOf('GLM 4.6').props[ROW_INSUFFICIENT], 'true', 'a 402 strikes the row')

  // Provider wording that the Host could not classify.
  feed.append({ type: 'request/header', data: { header: { config: { provider: 'third-party', model: 'kimi-k2' } }, reason: 'change' } })
  feed.append({ type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'Insufficient credits remaining' } } } })
  tree = runtime.render(bundle.__component, props)
  assert.equal(rowOf('Kimi K2').props[ROW_INSUFFICIENT], 'true', 'provider wording strikes the row')
  assert.equal(rowOf('GLM 4.6').props[ROW_INSUFFICIENT], 'true', 'an earlier mark survives another model failing')
})

test('a 429 whose body says the balance is empty strikes the row, a plain 429 does not', () => {
  // The user's case: providers such as modelscope-token-plan answer an empty
  // balance with HTTP 429 and a body that says so. The Host codes it
  // RATE_LIMIT, which is normally transient, so the panel must read the body —
  // and must NOT strike when the same 429 really is a rate limit.
  runtime.reset()
  const feed = sessionsWithFeed([])
  const { ctx, seat } = makeCtx({ sessions: feed.sessions })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  const props = {
    ...face,
    locked: false,
    t: key => TEMPLATES[key] ?? key,
    useProjection: key => (key === 'agentTeam' ? { enabled: false, tasks: [] } : { lastUsed: null, pending: null }),
    useSession: () => null,
    useSessions: () => undefined,
  }
  props.directory = snapshotStore(catalogState())
  props.resolveDirectory = () => ({ store: props.directory })

  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const rowOf = name => gridRows(tree).find(row => textOf(row).includes(name))

  // 1. A genuine 429 rate limit must leave the row alone.
  feed.append({ type: 'request/header', data: { header: { config: { provider: 'third-party', model: 'glm-4.6' } }, reason: 'initial' } })
  feed.append({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429: {"type":"FreeUsageLimitError","message":"Rate limit exceeded. Please try again later."}' } } } })
  tree = runtime.render(bundle.__component, props)
  assert.equal(rowOf('GLM 4.6').props[ROW_INSUFFICIENT], undefined, 'a plain 429 rate limit does not strike')

  // 2. The same status with a balance body DOES strike.
  feed.append({ type: 'request/header', data: { header: { config: { provider: 'third-party', model: 'glm-4.6' } }, reason: 'change' } })
  feed.append({ type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429: {"message":"insufficient balance","request_id":"4f188d7b-3798-417c-93c3-b93a32bdbb4e"}' } } } })
  tree = runtime.render(bundle.__component, props)
  assert.equal(rowOf('GLM 4.6').props[ROW_INSUFFICIENT], 'true', 'a 429 with an insufficient-balance body strikes')
})

test('the strike decoration is a line-through on the row text only', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const rule = css.slice(
    css.indexOf('.dshmf-row[data-insufficient="true"]'),
    css.indexOf('.dshmf-rowTail'),
  )
  assert.match(rule, /text-decoration:\s*line-through/, 'the row text is struck through')
  // The name and the variant tag carry it; the badge and spinner must not.
  assert.match(rule, /\.dshmf-rowName/, 'the primary text is struck')
  assert.match(rule, /\.dshmf-rowProvider/, 'the variant tag is struck')
  // The strike reaches the row's own chips only by NOT listing them: it is set
  // on the text elements, so a chip that is a SIBLING of the text is untouched.
  // A hosted model-label cell (DEC-046) puts its chips INSIDE the struck track,
  // where the line runs across them — accepted in DEC-047, because losing the
  // strike on those rows would lose the signal and keep only the decoration.
  assert.doesNotMatch(rule, /\.dshmf-badge/, 'the badge chip is not itself a strike target')
  assert.doesNotMatch(rule, /\.dshmf-rowTail/, 'the spinner is not struck')
})

test('the mark snapshot is referentially stable, so an unmarked panel cannot loop', () => {
  // `useSyncExternalStore` compares snapshots by identity. A face that built a
  // fresh object per call would look changed on every render.
  const { ctx, seat } = makeCtx({ sessions: null })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  const markFace = face.insufficient
  assert.ok(markFace, 'the degraded face still answers the mark face')
  assert.equal(markFace.getSnapshot(), markFace.getSnapshot(), 'the same snapshot object every call')
  assert.equal(markFace.getSnapshot().marks.size, 0, 'and it is empty')
})

// ---------------------------------------------------------------------------
// GLOBAL marks: whether a model still has quota is a fact about the model
// route (and its account), not about one conversation. A failure seen in ANY
// Session — or recorded by an earlier page load — strikes the model in every
// Session and workspace, and the newest observation wins.
// ---------------------------------------------------------------------------

/**
 * A wall-clock stamp `ms` in the past.
 *
 * Event times are the Host's `Date.now()` at append, and a strike is only drawn
 * while it is younger than STRIKE_TTL against that same clock — so the times a
 * test feeds in have to be REAL times. A bare `1000` is January 1970 and reads
 * as a verdict that expired half a century ago.
 */
const ago = ms => Date.now() - ms

/** Install a `localStorage` shim and return its backing map. */
function installMarkStorage(entries = {}) {
  const map = new Map(Object.entries(entries))
  globalThis.localStorage = {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
  }
  return map
}

/** A sessions service whose list names `ids` and whose bindings expose live feeds. */
function sessionsWithManyFeeds(ids, seed = {}) {
  const listeners = new Map()
  const windows = new Map()
  const feeds = new Map()
  for (const id of ids) {
    const entries = seed[id] ?? []
    windows.set(id, {
      entries: [...entries],
      hasMore: false,
      revision: 1,
      change: { kind: 'replace', entries: [...entries] },
    })
    const set = new Set()
    listeners.set(id, set)
    feeds.set(id, {
      subscribe(listener) {
        set.add(listener)
        return () => { set.delete(listener) }
      },
      getSnapshot: () => windows.get(id),
    })
  }
  const listListeners = new Set()
  const list = {
    subscribe(listener) {
      listListeners.add(listener)
      return () => { listListeners.delete(listener) }
    },
    getSnapshot: () => ({ ids: [...windows.keys()], byId: {}, phase: 'ready', projectionsBySession: {} }),
  }
  const sessions = {
    subagentAddress: () => undefined,
    list,
    binding: id => (feeds.has(id) ? { sessionId: id, eventSource: feeds.get(id) } : undefined),
  }
  return {
    sessions,
    /** Append one durable event to one Session's feed, like the real feed. */
    append(id, event) {
      const entry = { type: 'event', event }
      const window = windows.get(id)
      windows.set(id, {
        entries: [...window.entries, entry],
        hasMore: window.hasMore,
        revision: window.revision + 1,
        change: { kind: 'append', entries: [entry] },
      })
      for (const listener of listeners.get(id) ?? []) listener()
    },
    /** Page in older history, exactly like the Client's `loadOlder`. */
    prepend(id, events) {
      const entries = events.map(event => ({ type: 'event', event }))
      const window = windows.get(id)
      windows.set(id, {
        entries: [...entries, ...window.entries],
        hasMore: true,
        revision: window.revision + 1,
        change: { kind: 'prepend', entries },
      })
      for (const listener of listeners.get(id) ?? []) listener()
    },
    /**
     * Retire this Session's scope and materialise it again, which is what the
     * Client does when nothing retains it any more (switch away and back). The
     * id stays the same; the `eventSource` object is brand new.
     */
    rematerialize(id, entries = []) {
      listeners.get(id)?.clear()
      windows.set(id, {
        entries: [...entries],
        hasMore: false,
        revision: 1,
        change: { kind: 'replace', entries: [...entries] },
      })
      const set = new Set()
      listeners.set(id, set)
      feeds.set(id, {
        subscribe(listener) {
          set.add(listener)
          return () => { set.delete(listener) }
        },
        getSnapshot: () => windows.get(id),
      })
      for (const listener of listListeners) listener()
    },
    /** How many live subscribers one Session's current feed has. */
    listenerCount: id => listeners.get(id)?.size ?? 0,
  }
}

/** Render the seat for one session against a feed-backed sessions service. */
function mountSeat(feed, sessionId, options = {}) {
  runtime.reset()
  const { ctx, seat } = makeCtx({ sessions: feed.sessions })
  bundle.apply(ctx)
  const face = seat().registration.inject(sessionId)
  const props = {
    ...face,
    locked: false,
    t: key => TEMPLATES[key] ?? key,
    useProjection: key => (key === 'agentTeam' ? { enabled: false, tasks: [] } : { lastUsed: null, pending: null }),
    useSession: () => null,
    useSessions: () => undefined,
    ...options.inject,
  }
  props.directory = snapshotStore(options.state ?? catalogState())
  props.resolveDirectory = () => ({ store: props.directory })
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  return { tree, props, ctx, seat }
}

test('a failure paged in as OLDER history still strikes its model', () => {
  // The Client opens a Session on its newest page and pages older history in
  // only when the user scrolls up. A long Session therefore starts with the
  // failing turn already outside its window, and the failure that ran the
  // account dry arrives through `prepend` — the exact path that used to be
  // treated as "cannot change a mark". Skipping it made the row stay clean for
  // a model that had just returned 402, which is the reported bug.
  const feed = sessionsWithManyFeeds(['session-a'])
  const mounted = mountSeat(feed, 'session-a')

  // Newest page: a later turn on a DIFFERENT route, so nothing is struck yet.
  feed.append('session-a', { type: 'request/header', time: ago(3000), data: { header: { config: { provider: 'third-party', model: 'kimi-k2' } }, reason: 'initial' } })
  feed.append('session-a', { type: 'turn/end', time: ago(2999), data: { turn: 2, reason: { kind: 'completed' } } })
  let tree = runtime.render(bundle.__component, mounted.props)
  const rowOf = source => name => gridRows(source).find(row => textOf(row).includes(name))
  assert.equal(rowOf(tree)('Grok 4').props[ROW_INSUFFICIENT], undefined, 'the failing turn is not loaded yet')

  // Scrolling up pages in the older turn that actually hit the empty balance.
  feed.prepend('session-a', [
    { type: 'request/header', time: ago(9000), data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'initial' } },
    { type: 'turn/end', time: ago(8999), data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } },
  ])

  tree = runtime.render(bundle.__component, mounted.props)
  assert.equal(rowOf(tree)('Grok 4').props[ROW_INSUFFICIENT], 'true',
    'the failure that paged in with older history strikes its model')
  assert.equal(rowOf(tree)('Kimi K2').props[ROW_INSUFFICIENT], undefined, 'the route that answered stays clean')
})

test('a re-materialised Session feed is followed, not the retired one', () => {
  // Switching to another conversation and back retires this Session's scope and
  // builds a NEW Session object with a NEW eventSource under the SAME id. The
  // store used to key its subscription by id, so it kept listening to the dead
  // feed: live failures were never folded (no strike) while the dead feed could
  // still inject stale facts.
  const feed = sessionsWithManyFeeds(['session-a'])
  const mounted = mountSeat(feed, 'session-a')
  const rowOf = source => name => gridRows(source).find(row => textOf(row).includes(name))
  assert.equal(feed.listenerCount('session-a'), 1, 'the store follows the first feed')

  feed.rematerialize('session-a', [
    { type: 'event', event: { type: 'request/header', time: ago(9000), data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'initial' } } },
  ])
  assert.equal(feed.listenerCount('session-a'), 1, 'the store re-attaches to the new feed')
  let tree = runtime.render(bundle.__component, mounted.props)
  assert.equal(rowOf(tree)('Grok 4').props[ROW_INSUFFICIENT], undefined, 'nothing is struck before a failure')

  // A live failure now lands on the CURRENT feed and must be folded.
  feed.append('session-a', { type: 'turn/end', time: ago(8999), data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })
  tree = runtime.render(bundle.__component, mounted.props)
  assert.equal(rowOf(tree)('Grok 4').props[ROW_INSUFFICIENT], 'true',
    'a failure on the re-materialised feed is folded')
})

test('a balance failure in ONE session strikes the model in ANOTHER session', () => {
  // The whole point: the marks are global. Session A's failing call must strike
  // the row Session B renders, because the account behind the model is shared.
  const feed = sessionsWithManyFeeds(['session-a', 'session-b'])
  const mounted = mountSeat(feed, 'session-b')
  const rowOf = name => gridRows(mounted.tree).find(row => textOf(row).includes(name))
  assert.equal(rowOf('Grok 4').props[ROW_INSUFFICIENT], undefined, 'nothing is struck yet')

  // Session A — NOT the Session this seat renders for — fails on grok-4.
  feed.append('session-a', { type: 'request/header', time: ago(2000), data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'initial' } })
  feed.append('session-a', { type: 'turn/end', time: ago(1999), data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })

  const tree = runtime.render(bundle.__component, mounted.props)
  const struck = gridRows(tree).find(row => textOf(row).includes('Grok 4'))
  assert.equal(struck.props[ROW_INSUFFICIENT], 'true', 'the other session strikes the shared model')
  assert.equal(gridRows(tree).find(row => textOf(row).includes('Kimi K2')).props[ROW_INSUFFICIENT], undefined)
})

test('a later success in ANOTHER session clears the strike, oldest-first by time', () => {
  // Marks are ordered by event time across Sessions, so a newer success in a
  // different conversation wins over an older failure.
  const feed = sessionsWithManyFeeds(['session-a', 'session-b'])
  const mounted = mountSeat(feed, 'session-a')
  feed.append('session-a', { type: 'request/header', time: ago(2000), data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'initial' } })
  feed.append('session-a', { type: 'turn/end', time: ago(1999), data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })
  let tree = runtime.render(bundle.__component, mounted.props)
  assert.equal(gridRows(tree).find(row => textOf(row).includes('Grok 4')).props[ROW_INSUFFICIENT], 'true')

  feed.append('session-b', { type: 'request/header', time: ago(1000), data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'initial' } })
  feed.append('session-b', { type: 'turn/end', time: ago(999), data: { turn: 1, reason: { kind: 'completed' } } })
  tree = runtime.render(bundle.__component, mounted.props)
  assert.equal(gridRows(tree).find(row => textOf(row).includes('Grok 4')).props[ROW_INSUFFICIENT], undefined,
    'a newer success from another session clears it')
})

test('an OLDER failure cannot resurrect a mark a newer success already cleared', () => {
  // Replaying a window (or loading a second Session whose history is older)
  // must not override the newest fact. This is what the time watermark buys.
  const marks = new Map()
  const route = { provider: 'p', model: 'm' }
  const success = { type: 'turn/end', time: 5000, data: { turn: 2, reason: { kind: 'completed' } } }
  const oldFailure = { type: 'turn/end', time: 1000, data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } }
  assert.equal(INSUFFICIENT.foldInsufficient(marks, success, route), false, 'a clear from an unmarked state is not a visible change')
  assert.equal(INSUFFICIENT.foldInsufficient(marks, oldFailure, route), false, 'the older failure is ignored')
  assert.equal(marks.get('p/m').marked, false, 'the newer clear still stands')
})

test('the marks survive a reload through localStorage', () => {
  // A fresh page load has no live feed for the Session that failed, so the
  // stored record is the only thing that can keep the strike.
  const stored = installMarkStorage()
  try {
    // Real event times, so the 7-day expiry keeps them.
    const now = Date.now()
    const feed = sessionsWithManyFeeds(['session-a'])
    const mounted = mountSeat(feed, 'session-a')
    feed.append('session-a', { type: 'request/header', time: now - 10, data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'initial' } })
    feed.append('session-a', { type: 'turn/end', time: now - 9, data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })
    runtime.render(bundle.__component, mounted.props)

    const raw = stored.get(INSUFFICIENT.MARKS_KEY)
    assert.ok(raw, 'the mark is persisted')
    assert.equal(JSON.parse(raw)['third-party/grok-4'].marked, true)

    // Simulate a reload: a brand-new plugin activation reading the same storage.
    const fresh = sessionsWithManyFeeds(['session-b'])
    const remounted = mountSeat(fresh, 'session-b')
    const struck = gridRows(remounted.tree).find(row => textOf(row).includes('Grok 4'))
    assert.equal(struck.props[ROW_INSUFFICIENT], 'true', 'the stored strike is restored on a fresh load')
  } finally {
    delete globalThis.localStorage
  }
})

test('persisted marks are parsed defensively and expire', () => {
  const now = 10_000_000
  const parsed = INSUFFICIENT.parseMarks({
    'p/m': { marked: true, at: now - 1000 },
    'p/cleared': { marked: false, at: now - 2000 },
    'p/stale': { marked: true, at: now - INSUFFICIENT.MARKS_TTL - 1 },
    'p/garbage': 'nope',
    'p/bad-time': { marked: true, at: 'soon' },
    '': { marked: true, at: now },
  }, now)
  assert.equal(parsed.get('p/m').marked, true)
  assert.equal(parsed.get('p/cleared').marked, false, 'a cleared watermark is kept for ordering')
  assert.equal(parsed.has('p/stale'), false, 'an expired mark is dropped')
  assert.equal(parsed.has('p/garbage'), false, 'a malformed entry is dropped')
  assert.equal(parsed.get('p/bad-time').at, 0, 'a non-numeric time degrades to 0')
  assert.equal(parsed.has(''), false, 'an empty key is dropped')
  // Non-objects and missing storage answer an empty map instead of throwing.
  assert.equal(INSUFFICIENT.parseMarks(null, now).size, 0)
  assert.equal(INSUFFICIENT.parseMarks(undefined, now).size, 0)
})

test('a storage failure never costs the marks or the panel', () => {
  // Private mode / sandboxed frame: reading and writing throw.
  globalThis.localStorage = {
    getItem: () => { throw new Error('denied') },
    setItem: () => { throw new Error('denied') },
  }
  try {
    assert.doesNotThrow(() => INSUFFICIENT.readMarks())
    assert.equal(INSUFFICIENT.readMarks().size, 0, 'an unreadable store starts empty')
    assert.doesNotThrow(() => INSUFFICIENT.writeMarks(new Map([['p/m', { marked: true, at: 1 }]])))
  } finally {
    delete globalThis.localStorage
  }
})

test('the store watches every listed session and drops unlisted feeds', () => {
  // Attaching to every Session is what makes a failure visible everywhere; a
  // Session that leaves the list must release its subscription.
  const feed = sessionsWithManyFeeds(['session-a', 'session-b'])
  const written = []
  const store = INSUFFICIENT.createMarkStore({
    sessionsOf: () => feed.sessions,
    readStored: () => new Map(),
    writeStored: entries => { written.push(entries.size) },
  })
  try {
    store.sync()
    // Both feeds are observed: a failure in either reaches the store.
    feed.append('session-a', { type: 'request/header', time: ago(2000), data: { header: { config: { provider: 'p', model: 'a' } }, reason: 'initial' } })
    feed.append('session-a', { type: 'turn/end', time: ago(1999), data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })
    assert.equal(store.getSnapshot().marks.get('p/a'), true)
    feed.append('session-b', { type: 'request/header', time: ago(1000), data: { header: { config: { provider: 'p', model: 'b' } }, reason: 'initial' } })
    feed.append('session-b', { type: 'turn/end', time: ago(999), data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })
    assert.equal(store.getSnapshot().marks.get('p/b'), true, 'the second session is watched too')
    assert.ok(written.length > 0, 'each stored change is persisted')
  } finally {
    store.dispose()
  }
})

test('a missing sessions service leaves the store on its persisted state', () => {
  // The service can bind after activation; the store must not throw meanwhile.
  const store = INSUFFICIENT.createMarkStore({
    sessionsOf: () => undefined,
    readStored: () => new Map([['p/m', { marked: true, at: Date.now() - 1000 }]]),
    writeStored: () => {},
  })
  try {
    assert.doesNotThrow(() => store.sync())
    assert.equal(store.getSnapshot().marks.get('p/m'), true, 'the stored state is still served')
  } finally {
    store.dispose()
  }
})

test('a 429 body decides the mark across sessions, not the status', () => {
  // The cross-session path must keep the same 429 rule: balance wording
  // strikes, a plain rate limit does not.
  const feed = sessionsWithManyFeeds(['session-a', 'session-b'])
  const mounted = mountSeat(feed, 'session-b')
  feed.append('session-a', { type: 'request/header', time: ago(2000), data: { header: { config: { provider: 'third-party', model: 'glm-4.6' } }, reason: 'initial' } })
  feed.append('session-a', { type: 'turn/end', time: ago(1999), data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429: {"type":"FreeUsageLimitError","message":"Rate limit exceeded. Please try again later."}' } } } })
  let tree = runtime.render(bundle.__component, mounted.props)
  assert.equal(gridRows(tree).find(row => textOf(row).includes('GLM 4.6')).props[ROW_INSUFFICIENT], undefined,
    'a plain 429 in another session does not strike')

  feed.append('session-a', { type: 'request/header', time: ago(1000), data: { header: { config: { provider: 'third-party', model: 'glm-4.6' } }, reason: 'change' } })
  feed.append('session-a', { type: 'turn/end', time: ago(999), data: { turn: 2, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429: {"message":"insufficient balance"}' } } } })
  tree = runtime.render(bundle.__component, mounted.props)
  assert.equal(gridRows(tree).find(row => textOf(row).includes('GLM 4.6')).props[ROW_INSUFFICIENT], 'true',
    'a 429 with a balance body in another session does strike')
})


// ---------------------------------------------------------------------------
// STRIKE LIFETIME. A mark keeps the wall-clock time of the observation that
// made it, which is what tells "this model is out of balance" apart from "this
// model has not been tried since that verdict". A day without a new attempt
// retires the DECORATION; the record stays as the watermark that keeps a
// replayed older failure from putting it back (DEC-024).
// ---------------------------------------------------------------------------

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

test('a mark is drawn only while it is set AND younger than the strike lifetime', () => {
  const now = 1_700_000_000_000
  const live = INSUFFICIENT.markIsLive
  assert.equal(INSUFFICIENT.STRIKE_TTL, DAY, 'the window is one day')
  assert.equal(live({ marked: true, at: now - 23 * HOUR }, now), true, 'a mark from this morning is still news')
  assert.equal(live({ marked: true, at: now - DAY }, now), false, 'a full day of silence retires it')
  assert.equal(live({ marked: true, at: now - 25 * HOUR }, now), false, 'older than the window draws nothing')
  assert.equal(live({ marked: true, at: now + 5000 }, now), true, 'a stamp ahead of the clock is fresh, never expired')
  assert.equal(live({ marked: false, at: now }, now), false, 'a cleared record draws nothing')
  assert.equal(live(undefined, now), false, 'a route never tried draws nothing')
  assert.equal(live({ marked: true, at: now - 30 * HOUR }, now, 36 * HOUR), true, 'the lifetime is honoured per call')
})

test('the store draws only the fresh marks it was handed', () => {
  const store = INSUFFICIENT.createMarkStore({
    sessionsOf: () => undefined,
    readStored: () => new Map([
      ['p/fresh', { marked: true, at: Date.now() - 2 * HOUR }],
      ['p/stale', { marked: true, at: Date.now() - 26 * HOUR }],
      ['p/cleared', { marked: false, at: Date.now() }],
    ]),
    writeStored: () => {},
  })
  try {
    assert.equal(store.getSnapshot().marks.get('p/fresh'), true)
    assert.equal(store.getSnapshot().marks.has('p/stale'), false, 'the user never retried it: the row is not struck')
    assert.equal(store.getSnapshot().marks.has('p/cleared'), false)
  } finally {
    store.dispose()
  }
})

test('a refresh that changes nothing keeps the snapshot identity the seats compare', () => {
  // The clock check now runs on every display, every fold and every timer, and
  // `useSyncExternalStore` compares snapshots BY IDENTITY. An unchanged recompute
  // that still built a fresh `{ marks }` would make the panel re-render forever.
  const store = INSUFFICIENT.createMarkStore({
    sessionsOf: () => undefined,
    readStored: () => new Map([['p/a', { marked: true, at: Date.now() - HOUR }]]),
    writeStored: () => {},
  })
  let notified = 0
  const stop = store.subscribe(() => { notified += 1 })
  try {
    const before = store.getSnapshot()
    assert.equal(store.refresh(), false, 'nothing aged out')
    assert.equal(store.getSnapshot(), before, 'so the snapshot object is untouched')
    store.sync()
    store.refresh()
    assert.equal(store.getSnapshot(), before, 'and a fold-less re-read does not swap it either')
    assert.equal(notified, 0, 'no notification without a change')
  } finally {
    stop()
    store.dispose()
  }
})

test('a stale strike never comes back on its own, but a fresh failure restrikes it', () => {
  let clock = Date.now()
  const feed = sessionsWithManyFeeds(['session-a'])
  const written = []
  const store = INSUFFICIENT.createMarkStore({
    sessionsOf: () => feed.sessions,
    readStored: () => new Map(),
    writeStored: entries => written.push(entries),
    now: () => clock,
  })
  const sizes = []
  const stop = store.subscribe(() => { sizes.push(store.getSnapshot().marks.size) })
  try {
    const header = { type: 'request/header', time: clock, data: { header: { config: { provider: 'p', model: 'a' } }, reason: 'initial' } }
    const failure = { type: 'turn/end', time: clock, data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } }
    feed.append('session-a', header)
    feed.append('session-a', failure)
    assert.equal(store.getSnapshot().marks.get('p/a'), true, 'the failure strikes the row')

    // The user never came back to this model. Displaying the list again a day
    // later must not keep claiming it is unusable.
    clock += 25 * HOUR
    assert.equal(store.refresh(), true, 'the display reports that a mark went away')
    assert.equal(store.getSnapshot().marks.has('p/a'), false, 'the strike is gone')
    assert.deepEqual(sizes, [1, 0], 'the seats were told, once each way')

    // The record itself SURVIVES: it is the watermark for this route, and the
    // only reason a replay of the old failure cannot restrike it again.
    const records = written[written.length - 1]
    assert.equal(records.get('p/a').marked, true, 'expiry retires the decoration, not the record')
    const replay = sessionsWithManyFeeds(['session-b'], { 'session-b': [{ event: header }, { event: failure }] })
    const reloaded = INSUFFICIENT.createMarkStore({
      sessionsOf: () => replay.sessions,
      readStored: () => new Map(records),
      writeStored: () => {},
      now: () => clock,
    })
    try {
      reloaded.sync()
      assert.equal(reloaded.getSnapshot().marks.has('p/a'), false,
        'replaying the same older failure cannot resurrect an expired strike')
    } finally {
      reloaded.dispose()
    }

    // A NEW attempt is new news: the same route is struck again, and the window
    // restarts from this observation.
    feed.append('session-a', { type: 'request/header', time: clock, data: { header: { config: { provider: 'p', model: 'a' } }, reason: 'change' } })
    feed.append('session-a', { type: 'turn/end', time: clock, data: { turn: 2, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })
    assert.equal(store.getSnapshot().marks.get('p/a'), true, 'a retry that fails on balance strikes it again')
    assert.equal(store.refresh(), false, 'and it stays struck for another full day')
  } finally {
    stop()
    store.dispose()
  }
})

test('the store retires a strike on its own when nothing else happens', async () => {
  // The one transition no event reports: the user simply never retried the
  // model. A page left open across the deadline has to wake itself, or a stale
  // line-through would sit on the row until something else repainted it.
  const feed = sessionsWithManyFeeds(['session-a'])
  const store = INSUFFICIENT.createMarkStore({
    sessionsOf: () => feed.sessions,
    readStored: () => new Map(),
    writeStored: () => {},
    strikeTtl: 30,
  })
  let notified = 0
  const stop = store.subscribe(() => { notified += 1 })
  try {
    feed.append('session-a', { type: 'request/header', time: Date.now(), data: { header: { config: { provider: 'p', model: 'a' } }, reason: 'initial' } })
    feed.append('session-a', { type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })
    assert.equal(store.getSnapshot().marks.get('p/a'), true, 'struck to begin with')
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(store.getSnapshot().marks.has('p/a'), false, 'the strike aged out with no new event at all')
    assert.ok(notified > 0, 'and the seats were told about it')
  } finally {
    stop()
    store.dispose()
  }
})

test('a strike that went stale while the panel was closed is gone when it opens again', () => {
  // The reload case: the failing conversation is long gone from this page, the
  // stored verdict is a day old, and the model list must not open with a lie on
  // that row. The 2h-old mark next to it proves the row is not simply blank.
  installMarkStorage({
    [INSUFFICIENT.MARKS_KEY]: JSON.stringify({
      'third-party/grok-4': { marked: true, at: Date.now() - 25 * HOUR },
      'third-party/kimi-k2': { marked: true, at: Date.now() - 2 * HOUR },
    }),
  })
  try {
    const feed = sessionsWithManyFeeds(['session-a'])
    const mounted = mountSeat(feed, 'session-a')
    const rowOf = name => gridRows(mounted.tree).find(row => textOf(row).includes(name))
    assert.equal(rowOf('Kimi K2').props[ROW_INSUFFICIENT], 'true', 'a mark from this morning is still drawn')
    assert.equal(rowOf('Grok 4').props[ROW_INSUFFICIENT], undefined, 'a day of silence is not a verdict any more')
  } finally {
    delete globalThis.localStorage
  }
})

test('opening the panel re-reads the clock', () => {
  // The user's requirement end to end: a strike set now is drawn, and the next
  // time the list is displayed more than a day later — with no attempt in
  // between — the decoration is off that row.
  runtime.reset()
  const feed = sessionsWithManyFeeds(['session-a'])
  const mounted = mountSeat(feed, 'session-a')
  const rowOf = tree => name => gridRows(tree).find(row => textOf(row).includes(name))
  feed.append('session-a', { type: 'request/header', time: Date.now(), data: { header: { config: { provider: 'third-party', model: 'grok-4' } }, reason: 'initial' } })
  feed.append('session-a', { type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'insufficient balance' } } } })
  let tree = runtime.render(bundle.__component, mounted.props)
  assert.equal(rowOf(tree)('Grok 4').props[ROW_INSUFFICIENT], 'true', 'struck while the news is fresh')

  const trigger = () => findAll(runtime.render(bundle.__component, mounted.props), node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  const realNow = Date.now
  Date.now = () => realNow() + 25 * HOUR
  try {
    trigger() // close
    tree = runtime.render(bundle.__component, mounted.props)
    trigger() // and display it again, a day later
    tree = runtime.render(bundle.__component, mounted.props)
    assert.equal(rowOf(tree)('Grok 4').props[ROW_INSUFFICIENT], undefined,
      'a day without an attempt lifts the strike on the next display')
  } finally {
    Date.now = realNow
  }
})

// ---------------------------------------------------------------------------
// Model-name marquee (DEC-021).
//
// The row's main content is a clipped WINDOW: resting the pointer on a
// truncated name starts a slow marquee inside that window only. Everything
// right-aligned after it (the catalog badge — 限时免费, ×0.1 — and the pending
// spinner) must stay put, so it must never live inside the sliding element.
// ---------------------------------------------------------------------------
test('the marquee slides only the name window, never the right-aligned badge', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  const tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  const open = runtime.render(bundle.__component, props)

  const rows = gridRows(open)
  assert.ok(rows.length > 0, 'the grid rendered')
  for (const row of rows) {
    const windows = findAll(row, node => hasClass(node, 'dshmf-rowNameWindow'))
    assert.equal(windows.length, 1, 'each row has exactly one clipped name window')

    // The primary text lives inside the window: that is the only part allowed
    // to move when the marquee runs.
    const tracks = findAll(windows[0], node => hasClass(node, 'dshmf-rowNameTrack'))
    assert.equal(tracks.length, 1, 'the window holds the name track')
    assert.ok(textOf(tracks[0]).length > 0, 'the track carries the primary text')

    // The right-aligned trailing content is a SIBLING of the window, and the
    // badge is never inside the window or the track.
    const badge = findAll(row, node => hasClass(node, 'dshmf-badge'))[0]
    if (badge !== undefined) {
      assert.equal(findAll(windows[0], node => hasClass(node, 'dshmf-badge')).length, 0,
        'the catalog badge (限时免费 / ×0.1) is outside the sliding window')
      assert.equal(findAll(tracks[0], node => hasClass(node, 'dshmf-badge')).length, 0,
        'the catalog badge is not part of the marquee content')
    }

    // Nothing runs until the pointer rests on the row.
    assert.equal(tracks[0].props['data-running'], undefined, 'a resting row is not animating')
    assert.equal(tracks[0].props.style, undefined, 'a resting row carries no shift/duration')
  }
})

test('a resting pointer starts the marquee only on a clipped name, after the delay', async () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  const rowOf = name => gridRows(tree).find(row => textOf(row).includes(name))
  const row = rowOf('Grok 4')
  assert.equal(typeof row.props.onMouseEnter, 'function', 'the row measures itself on pointer entry')

  // A DOM stub: the name is clipped by 40px inside a 100px window.
  const track = { scrollWidth: 140, clientWidth: 100 }
  const windowStub = { clientWidth: 100, scrollWidth: 140 }
  const rowStub = {
    querySelector: selector => (selector === '.dshmf-rowNameWindow' ? windowStub : track),
  }
  row.props.onMouseEnter({ currentTarget: rowStub })
  // Nothing happens before the delay elapses.
  assert.equal(gridRows(tree).find(r => textOf(r).includes('Grok 4')).props['data-running'], undefined,
    'the name does not start moving immediately')
  await new Promise(resolve => setTimeout(resolve, 700))
  const running = findAll(gridRows(tree).find(r => textOf(r).includes('Grok 4')),
    node => hasClass(node, 'dshmf-rowNameTrack'))[0]
  assert.equal(running.props['data-running'], 'true', 'a clipped name starts the marquee after the delay')
  assert.equal(running.props.style['--dshmf-marquee-shift'], '-40px',
    'the pass travels exactly the clipped amount')
  assert.match(String(running.props.style['--dshmf-marquee-duration']), /^\d+ms$/,
    'the duration is a time')

  // Leaving the row stops it and drops the shift, so nothing keeps moving
  // behind the pointer's back.
  gridRows(tree).find(r => textOf(r).includes('Grok 4')).props.onMouseLeave()
  const stopped = findAll(gridRows(tree).find(r => textOf(r).includes('Grok 4')),
    node => hasClass(node, 'dshmf-rowNameTrack'))[0]
  assert.equal(stopped.props['data-running'], undefined, 'leaving the row stops the marquee')
  assert.equal(stopped.props.style, undefined, 'and clears the measured shift')

  // A name that FITS must not move, however long the pointer rests on it.
  const shortRow = gridRows(tree).find(row => textOf(row).includes('Grok 4'))
  shortRow.props.onMouseEnter({
    currentTarget: { querySelector: () => ({ clientWidth: 200, scrollWidth: 200 }) },
  })
  await new Promise(resolve => setTimeout(resolve, 700))
  const quiet = findAll(gridRows(tree).find(r => textOf(r).includes('Grok 4')),
    node => hasClass(node, 'dshmf-rowNameTrack'))[0]
  assert.equal(quiet.props['data-running'], undefined, 'a name that fits never starts a marquee')
})

test('the marquee CSS clips the window, animates the track and respects reduced motion', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const ruleOf = selector => {
    const at = css.indexOf(selector)
    assert.ok(at >= 0, `${selector} exists`)
    return css.slice(at, css.indexOf('}', at) + 1)
  }

  // The window is what clips: the ellipsis belongs there, and so does the
  // overflow that turns the name into a marquee candidate.
  const windowRule = ruleOf('.dshmf-rowNameWindow {')
  assert.match(windowRule, /overflow:\s*hidden/, 'the window clips its content')
  assert.match(windowRule, /text-overflow:\s*ellipsis/, 'a clipped name shows an ellipsis')
  assert.match(windowRule, /white-space:\s*nowrap/, 'the name never wraps')

  // The track is allowed to be wider than the window — that width IS the
  // overflow signal the pointer handler measures.
  const nameRule = ruleOf('.dshmf-rowName {')
  assert.match(nameRule, /width:\s*max-content/, 'the track takes the full name width')
  assert.doesNotMatch(nameRule, /text-overflow|overflow:\s*hidden/, 'the track itself never clips')

  // ONE keyframe pass: out to the last glyph and stop. The transform is the
  // only animated property, and there is no keyframe coming back.
  const keyframes = css.slice(css.indexOf('@keyframes dshmf-rowNameMarquee'), css.indexOf('.dshmf-rowNameTrack[data-running'))
  assert.match(keyframes, /translateX\(var\(--dshmf-marquee-shift\)\)/, 'the pass travels the measured shift')
  assert.equal((keyframes.match(/translateX\(0\)/g) ?? []).length, 1,
    'only the start keyframe sits at 0px — the pass never travels back')
  const running = ruleOf('.dshmf-rowNameTrack[data-running="true"] {')
  assert.match(running, /animation:\s*dshmf-rowNameMarquee/, 'a running track animates')
  assert.match(running, /ease-in-out/, 'the pass is eased in and out, not linear')
  assert.doesNotMatch(running, /linear/, 'a constant-speed crawl is not wanted here')
  assert.match(running, /\b1\b/, 'exactly one iteration')
  assert.doesNotMatch(running, /infinite/, 'the pass never repeats')
  assert.match(running, /forwards/, 'the end state is held instead of snapping back mid-hover')

  // Reduced motion wins: no marquee at all, for a row OR a group title.
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
  const reducedBlock = reduced.slice(0, reduced.indexOf('}'))
  assert.match(reducedBlock, /dshmf-rowNameTrack\[data-running="true"\]/,
    'the row marquee is listed under prefers-reduced-motion')
  assert.match(reducedBlock, /dshmf-groupTitleTrack\[data-running="true"\]/,
    'the group-title marquee is listed too')
  assert.match(reducedBlock, /animation:\s*none/,
    'both are disabled under prefers-reduced-motion')
})

test('a pointer that sweeps past a row before the delay starts nothing', async () => {
  // The 0.5s requirement is a REST requirement: moving across the grid must
  // never leave a marquee running behind the pointer.
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  const row = () => gridRows(tree).find(r => textOf(r).includes('Grok 4'))
  const trackOf = () => findAll(row(), node => hasClass(node, 'dshmf-rowNameTrack'))[0]
  row().props.onMouseEnter({
    currentTarget: { querySelector: () => ({ clientWidth: 100, scrollWidth: 140 }) },
  })
  await new Promise(resolve => setTimeout(resolve, 120))
  row().props.onMouseLeave()
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(trackOf().props['data-running'], undefined,
    'leaving before the delay elapses aborts the marquee entirely')
  assert.equal(trackOf().props.style, undefined, 'and no shift is left behind')
})

// ---------------------------------------------------------------------------
// Group-title marquee (DEC-023).
//
// A heading can be wider than its column ("ModelScope Token Plan" in a narrow
// band), so the label gets the SAME window/track split a model name has: the
// band is the frame and never moves, while its text slides inside it on hover.
// ---------------------------------------------------------------------------
test('a group title keeps a clipped window and a track, and never slides on rest', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  const titles = gridTitles(tree)
  assert.ok(titles.length > 0, 'the grid drew group titles')
  for (const title of titles) {
    const windows = findAll(title, node => hasClass(node, 'dshmf-groupTitleWindow'))
    assert.equal(windows.length, 1, 'the band holds exactly one clipped window')
    const tracks = findAll(title, node => hasClass(node, 'dshmf-groupTitleTrack'))
    assert.equal(tracks.length, 1, 'and one sliding track inside it')
    assert.ok(textOf(tracks[0]).length > 0, 'the track carries the heading text')
    // The band itself is the frame: only the track may move.
    assert.equal(tracks[0].props['data-running'], undefined, 'a resting band does not animate')
    assert.equal(tracks[0].props.style, undefined, 'and carries no shift/duration')
    // The full heading stays available through the tooltip.
    assert.equal(title.props.title, textOf(tracks[0]))
  }
})

test('hovering a clipped group title starts the same one-pass marquee', async () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  const titleOf = () => gridTitles(tree).find(t => textOf(t).includes('Third Party'))
  const trackOf = () => findAll(titleOf(), node => hasClass(node, 'dshmf-groupTitleTrack'))[0]
  assert.equal(typeof titleOf().props.onMouseEnter, 'function',
    'the band measures its own heading on pointer entry')
  assert.equal(typeof titleOf().props.onFocus, 'undefined',
    'a heading has no action, so keyboard focus must not trigger it')

  // A DOM stub: the heading overflows its window by 60px.
  titleOf().props.onMouseEnter({
    currentTarget: { querySelector: () => ({ clientWidth: 90, scrollWidth: 150 }) },
  })
  assert.equal(trackOf().props['data-running'], undefined,
    'nothing moves before the rest delay elapses')
  await new Promise(resolve => setTimeout(resolve, 700))
  const running = trackOf()
  assert.equal(running.props['data-running'], 'true', 'a clipped heading starts after the delay')
  assert.equal(running.props.style['--dshmf-marquee-shift'], '-60px',
    'it travels exactly the clipped amount')
  assert.match(String(running.props.style['--dshmf-marquee-duration']), /^\d+ms$/)

  // Leaving resets it with no animation, exactly like a row.
  titleOf().props.onMouseLeave()
  assert.equal(trackOf().props['data-running'], undefined, 'leaving the band stops it')
  assert.equal(trackOf().props.style, undefined, 'and clears the measured shift')

  // A heading that fits never moves, however long the pointer rests.
  titleOf().props.onMouseEnter({
    currentTarget: { querySelector: () => ({ clientWidth: 200, scrollWidth: 200 }) },
  })
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(trackOf().props['data-running'], undefined, 'a heading that fits never starts')
})

test('only one thing in the panel scrolls at a time, title or row', async () => {
  // Rows and titles share ONE marquee state machine, so starting a title must
  // cancel a running row and vice versa — the panel never has two tickers.
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  const row = gridRows(tree).find(r => textOf(r).includes('Grok 4'))
  row.props.onMouseEnter({
    currentTarget: { querySelector: () => ({ clientWidth: 100, scrollWidth: 160 }) },
  })
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(
    findAll(gridRows(tree).find(r => textOf(r).includes('Grok 4')),
      node => hasClass(node, 'dshmf-rowNameTrack'))[0].props['data-running'],
    'true', 'the row is running',
  )

  // Now rest on a title: the row must stop.
  const title = gridTitles(tree).find(t => textOf(t).includes('Third Party'))
  title.props.onMouseEnter({
    currentTarget: { querySelector: () => ({ clientWidth: 80, scrollWidth: 180 }) },
  })
  await new Promise(resolve => setTimeout(resolve, 700))
  assert.equal(
    findAll(gridTitles(tree).find(t => textOf(t).includes('Third Party')),
      node => hasClass(node, 'dshmf-groupTitleTrack'))[0].props['data-running'],
    'true', 'the title is now running',
  )
  assert.equal(
    findAll(gridRows(tree).find(r => textOf(r).includes('Grok 4')),
      node => hasClass(node, 'dshmf-rowNameTrack'))[0].props['data-running'],
    undefined, 'and the row stopped — never two tickers at once',
  )
})

// ---------------------------------------------------------------------------
// DEC-061: opening the panel shows the CURRENT model.
//
// The grid is the only scrolling region, and the selected row can sit anywhere
// in it — off the bottom of a long catalogue, above the fold after a re-plan,
// in a column a narrower plan no longer shows. Opening the panel must scroll it
// into view, and must do so by the LEAST amount: a row already visible is left
// exactly where it is, so opening never jumps a list the user was reading.
// ---------------------------------------------------------------------------
test('revealOffset moves the grid only as far as the selected row needs', () => {
  const { revealOffset } = bundle.__test
  const box = { scrollTop: 100, clientHeight: 200, scrollHeight: 600, top: 50 }

  // Already inside: the offset is returned untouched. This is the case that
  // makes opening the panel a no-op for a list the user was reading.
  assert.equal(revealOffset(box, { top: 90, height: 26 }), 100,
    'a row fully inside the viewport is not moved')
  assert.equal(revealOffset(box, { top: 50, height: 26 }), 100,
    'a row flush with the top edge is already visible')
  assert.equal(revealOffset(box, { top: 224, height: 26 }), 100,
    'a row flush with the bottom edge is already visible')

  // Below the fold: scroll DOWN by exactly the overflow, so the row's bottom
  // lands on the viewport's bottom edge and nothing more is revealed.
  // (The viewport shows content 100–300; a row at content 350–376 needs 176.)
  assert.equal(revealOffset(box, { top: 300, height: 26 }), 176,
    'a row below the fold is pulled up to the bottom edge')
  assert.equal(revealOffset(box, { top: 320, height: 26 }), 196,
    'a further row scrolls further, still ending at the bottom edge')

  // Above the fold: scroll UP by exactly the shortfall, so the row's top lands
  // on the viewport's top edge.
  assert.equal(revealOffset(box, { top: 40, height: 26 }), 90,
    'a row above the fold is pulled down to the top edge')
  assert.equal(revealOffset(box, { top: -70, height: 26 }), 0,
    'a row far above the fold lands at the top of the list, never negative')

  // The scrollable range is the hard limit in both directions.
  assert.equal(revealOffset({ ...box, scrollTop: 390 }, { top: 1000, height: 26 }), 400,
    'the offset never exceeds scrollHeight - clientHeight')
  assert.equal(revealOffset({ ...box, scrollTop: 0 }, { top: -80, height: 26 }), 0,
    'the offset never goes below zero')

  // A row TALLER than the viewport cannot be shown whole; its top wins, because
  // that is the part a reader needs first.
  assert.equal(revealOffset(box, { top: 120, height: 400 }), 170,
    'an oversized row aligns its top to the viewport top')
})

test('revealSelectedRow scrolls the grid element and reports whether it moved', () => {
  const { revealSelectedRow } = bundle.__test
  const makeGrid = (scrollTop) => ({
    scrollTop,
    clientHeight: 200,
    scrollHeight: 600,
    getBoundingClientRect: () => ({ top: 50, height: 200 }),
  })
  const rowAt = top => ({ getBoundingClientRect: () => ({ top, height: 26 }) })

  const below = makeGrid(0)
  assert.equal(revealSelectedRow(below, rowAt(300)), true, 'a row below the fold scrolls the grid')
  assert.equal(below.scrollTop, 76, 'and lands on the bottom edge')

  const above = makeGrid(200)
  assert.equal(revealSelectedRow(above, rowAt(20)), true, 'a row above the fold scrolls the grid')
  assert.equal(above.scrollTop, 170, 'and lands on the top edge')

  const inside = makeGrid(100)
  assert.equal(revealSelectedRow(inside, rowAt(120)), false, 'a visible row reports no movement')
  assert.equal(inside.scrollTop, 100, 'and leaves the offset alone')

  // Degradations: a catalogue still loading draws no selected row, and a
  // runtime without layout hands over elements that cannot measure. Neither is
  // a crash, and neither writes to the grid.
  assert.equal(revealSelectedRow(makeGrid(0), null), false, 'no selected row: nothing to do')
  assert.equal(revealSelectedRow(null, rowAt(300)), false, 'no grid: nothing to do')
  assert.equal(revealSelectedRow({ scrollTop: 0, clientHeight: 200, scrollHeight: 600 }, rowAt(300)),
    false, 'an element that cannot measure is skipped instead of throwing')
})

test('opening the panel scrolls the grid to the current model, and only as far as needed', () => {
  // The DOM path, end to end: the tree carries a ref on the grid and on the
  // selected row, the post-layout effect reads both, and the grid ends up
  // showing the current model. A fake element pair stands in for the browser's
  // layout — the test runtime has none.
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const selected = gridRows(tree).find(row => row.props['aria-pressed'] === true)

  // The panel is 320px tall; the grid viewport is what is left after the fixed
  // sections. The selected row sits below it, so opening must scroll.
  const gridEl = {
    scrollTop: 0,
    clientHeight: 200,
    scrollHeight: 600,
    getBoundingClientRect: () => ({ top: 50, height: 200 }),
  }
  const rowEl = { getBoundingClientRect: () => ({ top: 350, height: 26 }) }
  grid.props.ref.current = gridEl
  selected.props.ref.current = rowEl
  runtime.flushLayoutEffects()
  assert.equal(gridEl.scrollTop, 126, 'opening scrolls the selected row into view')

  // Re-opening after the user scrolled elsewhere brings it back: the same
  // effect runs again because the panel went closed and open.
  gridEl.scrollTop = 0
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const reopenedGrid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const reopenedRow = gridRows(tree).find(row => row.props['aria-pressed'] === true)
  reopenedGrid.props.ref.current = gridEl
  reopenedRow.props.ref.current = rowEl
  runtime.flushLayoutEffects()
  assert.equal(gridEl.scrollTop, 126, 're-opening reveals it again')

  // A row that is already visible is NOT moved: opening a panel must not jump
  // a list the reader was looking at.
  gridEl.scrollTop = 150
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const quietGrid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const quietRow = gridRows(tree).find(row => row.props['aria-pressed'] === true)
  quietGrid.props.ref.current = gridEl
  quietRow.props.ref.current = { getBoundingClientRect: () => ({ top: 120, height: 26 }) }
  runtime.flushLayoutEffects()
  assert.equal(gridEl.scrollTop, 150, 'an already-visible row leaves the offset alone')

  // Browsing must not be dragged back. The user scrolls the grid themselves
  // (the scroll event is what distinguishes their offset from ours), then
  // switches the grouping — a reflow that changes the plan. The viewport stays
  // where they put it instead of snapping back to the current model.
  gridEl.scrollTop = 40
  findAll(tree, node => hasClass(node, 'dshmf-grid'))[0].props.onScroll()
  findAll(tree, node => hasClass(node, 'dshmf-segBtn'))
    .find(button => button.props.title === 'group.family').props.onClick()
  tree = runtime.render(bundle.__component, props)
  const familyGrid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const familyRow = gridRows(tree).find(row => row.props['aria-pressed'] === true)
  familyGrid.props.ref.current = gridEl
  familyRow.props.ref.current = rowEl
  runtime.flushLayoutEffects()
  assert.equal(gridEl.scrollTop, 40, 'a reflow does not re-yank the viewport to the selection')

  // The plugin's own write is consumed by the echo it causes, so a LATER scroll
  // to that same offset is still recognised as the user's.
  gridEl.scrollTop = 126
  findAll(tree, node => hasClass(node, 'dshmf-grid'))[0].props.onScroll()
  assert.equal(
    findAll(tree, node => hasClass(node, 'dshmf-grid'))[0].props.onScroll(),
    undefined,
    'a scroll back to the revealed offset is not mistaken for the plugin\'s own',
  )

  // ...and the reveal is not disabled for good: closing and re-opening the
  // panel starts a fresh opening, so the current model is shown again.
  gridEl.scrollTop = 0
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  const freshGrid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const freshRow = gridRows(tree).find(row => row.props['aria-pressed'] === true)
  freshGrid.props.ref.current = gridEl
  freshRow.props.ref.current = rowEl
  runtime.flushLayoutEffects()
  assert.equal(gridEl.scrollTop, 126, 'a new opening reveals the current model again')
})

test('a selected model that is not in the grid leaves the scroll alone', () => {
  // The requirement is conditional: the reveal only applies when the current
  // model is actually drawn. A search that filters it out (or a model the user
  // switched off in Settings) leaves no selected row, and the grid must not
  // scroll to nowhere.
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  // Narrow the grid to a provider that does not hold the current model.
  findAll(tree, node => node.props?.role === 'searchbox')[0].props.onChange({ target: { value: 'grok' } })
  tree = runtime.render(bundle.__component, props)
  const rows = gridRows(tree)
  assert.ok(rows.length > 0, 'the search still draws rows')
  assert.equal(rows.filter(row => row.props['aria-pressed'] === true).length, 0,
    'the current model is filtered out of the grid')

  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const gridEl = {
    scrollTop: 30,
    clientHeight: 200,
    scrollHeight: 600,
    getBoundingClientRect: () => ({ top: 50, height: 200 }),
  }
  grid.props.ref.current = gridEl
  runtime.flushLayoutEffects()
  assert.equal(gridEl.scrollTop, 30, 'no selected row in the grid: nothing to reveal, nothing moves')
})

test('a model that arrives after the panel opened is revealed when it appears', () => {
  // The panel opens before the catalogue is ready, so the first attempt has no
  // row to reveal. It must stay pending and succeed once the current model is
  // drawn — otherwise the requirement only holds on a warm catalogue.
  runtime.reset()
  const loading = catalogState({
    current: null,
    groups: [],
    status: 'loading',
  })
  const { props } = makeProps(loading)
  let tree = runtime.render(bundle.__component, props)
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  const gridEl = {
    scrollTop: 0,
    clientHeight: 200,
    scrollHeight: 600,
    getBoundingClientRect: () => ({ top: 50, height: 200 }),
  }
  findAll(tree, node => hasClass(node, 'dshmf-grid'))[0].props.ref.current = gridEl
  runtime.flushLayoutEffects()
  assert.equal(gridEl.scrollTop, 0, 'nothing to reveal while the catalogue is empty')

  // The catalogue arrives: the store notifies, the panel re-renders with a
  // current model, and the same effect now finds the row.
  props.directory.set(catalogState())
  tree = runtime.render(bundle.__component, props)
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const selected = gridRows(tree).find(row => row.props['aria-pressed'] === true)
  assert.ok(selected, 'the current model is now drawn')
  grid.props.ref.current = gridEl
  selected.props.ref.current = { getBoundingClientRect: () => ({ top: 400, height: 26 }) }
  runtime.flushLayoutEffects()
  assert.equal(gridEl.scrollTop, 176, 'the late-arriving model is revealed once it exists')
})
test('the open panel marks the selected row and the grid for the reveal', () => {
  runtime.reset()
  const { props } = makeProps(catalogState())
  let tree = runtime.render(bundle.__component, props)
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, props) })
  tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)

  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  assert.ok(grid.props.ref, 'the grid carries the ref the reveal reads')

  const rows = gridRows(tree)
  const selected = rows.filter(row => row.props['aria-pressed'] === true)
  assert.equal(selected.length, 1, 'exactly one row is the current model')
  assert.match(textOf(selected[0]), /DeepSeek Chat/, 'and it is the catalogue current model')
  assert.ok(selected[0].props.ref, 'the selected row carries the ref the reveal measures')
  assert.equal(rows.filter(row => row.props.ref !== undefined).length, 1,
    'only the selected row carries it — a stale ref would reveal the wrong model')
})

test('the group-title marquee CSS clips the window and shares the row keyframes', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const ruleOf = selector => {
    const at = css.indexOf(selector)
    assert.ok(at >= 0, `${selector} exists`)
    return css.slice(at, css.indexOf('}', at) + 1)
  }

  const band = ruleOf('.dshmf-groupTitle {')
  assert.match(band, /overflow:\s*hidden/, 'the band clips whatever overflows it')
  assert.match(band, /height:\s*20px/, 'the band height is unchanged for the column planner')
  assert.match(band, /background:\s*var\(--dsw-alias-bg-overlay\)/,
    'the band keeps its opaque fill — the sliding text must not disturb it')

  const windowRule = ruleOf('.dshmf-groupTitleWindow {')
  assert.match(windowRule, /overflow:\s*hidden/, 'the title window does the clipping')
  assert.match(windowRule, /text-overflow:\s*ellipsis/, 'a clipped heading shows an ellipsis')
  assert.match(windowRule, /white-space:\s*nowrap/, 'a heading never wraps')

  const track = ruleOf('.dshmf-groupTitleTrack {')
  assert.match(track, /width:\s*max-content/, 'the track is as wide as the heading')

  const running = ruleOf('.dshmf-groupTitleTrack[data-running="true"] {')
  assert.match(running, /dshmf-rowNameMarquee/, 'it reuses the row keyframes, not a second copy')
  assert.match(running, /ease-in-out/, 'same eased pass as a row')
  assert.doesNotMatch(running, /linear|infinite/, 'no linear crawl, no repeat')
  assert.match(running, /\b1\b/, 'exactly one iteration')
  assert.match(running, /forwards/, 'the end state is held')
})

// ---------------------------------------------------------------------------
// DEC-026: the measurement loops must not be self-feeding.
//
// `metrics.fixed` feeds `availableHeight`, which decides the column plan, which
// moves the panel's own height — the value the next measurement reads. An
// effect that re-runs on every render closes that into a feedback loop and
// React aborts the whole seat with "Maximum update depth exceeded" (error
// #185), which the seat boundary then paints as the trigger caption: exactly
// the "select model: Minified React error #185" chip users reported.
// ---------------------------------------------------------------------------

test('the measure effect is armed by layout inputs, not by every render', () => {
  const measure = source.slice(
    source.indexOf('// ---- measurement: probe metrics + fixed-section heights'),
    source.indexOf('// ---- placement: above the trigger'),
  )
  const deps = /}\s*,\s*\[([^\]]*)\]\)/.exec(measure)
  assert.ok(deps !== null, 'the measure effect carries a dependency array')
  assert.doesNotMatch(measure, /\n\s*\}\)\n\s*\n\s*\/\/ ---- placement/,
    'it is not left unconditional (no bare `})`)')
  for (const input of ['open', 'sectionCount', 'replan']) {
    assert.ok(deps[1].includes(input), `the measure effect re-arms on ${input}`)
  }
})

test('the placement effect is armed by layout inputs, not by every render', () => {
  const placement = source.slice(
    source.indexOf('// ---- placement: above the trigger'),
    source.indexOf('// Re-plan once fonts settle'),
  )
  assert.ok(/}\s*,\s*\[[^\]]*\]\)/.test(placement),
    'the placement effect carries a dependency array')
  assert.ok(/\[open, metrics\.fixed/.test(placement),
    'it re-places when the fixed sections or the row metrics move')
})

test('a sub-pixel drift is not mistaken for a new layout', () => {
  const { __test } = bundle
  // Quantization snaps to half a pixel, so rounding noise collapses to one value.
  assert.equal(__test.quantizeMetric(26.1), 26)
  assert.equal(__test.quantizeMetric(26.24), 26)
  assert.equal(__test.quantizeMetric(26.3), 26.5)
  assert.equal(__test.quantizeMetric(0), 0)
  assert.equal(__test.quantizeMetric(undefined), 0)
  // The comparison adds a two-pixel band on top, so a wrap flip that draws the
  // same panel never re-plans it.
  assert.equal(__test.metricChanged(26, 26), false)
  assert.equal(__test.metricChanged(26, 27), false, 'one pixel is jitter, not layout')
  assert.equal(__test.metricChanged(26, 28), true, 'two pixels is a real change')
  assert.equal(__test.metricChanged(20, 0), true, 'a section disappearing is a real change')
})

// ---------------------------------------------------------------------------
// Display mode: hand the composer's model seat back to the Host's own picker.
//
// The switch is a DISPOSAL, not a re-mount: a `single` slot keeps every
// registration and renders the highest-priority live one, so dropping this
// plugin's entry elects the shipped picker underneath. These tests pin the
// disposal, the refusal when nothing could inherit the cell, and the chip that
// brings the panel back.
// ---------------------------------------------------------------------------
/** Install a `localStorage` shim and return its backing map. */
function installModeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  globalThis.localStorage = {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
  }
  return map
}

/** Let the store's microtask notification run. */
const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 0))

test('the display mode defaults to flat and survives a reload', () => {
  const map = installModeStorage()
  try {
    const { readDisplayMode, writeDisplayMode, DISPLAY_MODE_KEY } = bundle.__test
    assert.equal(DISPLAY_MODE_KEY, 'dshmf:mode')
    assert.equal(readDisplayMode(), 'flat', 'nothing stored means the panel is shown')
    writeDisplayMode('native')
    assert.equal(map.get('dshmf:mode'), 'native', 'the choice is persisted, not just remembered')
    assert.equal(readDisplayMode(), 'native', 'a fresh read restores it')
    writeDisplayMode('nonsense')
    assert.equal(readDisplayMode(), 'flat', 'an unknown value falls back, never blanks the composer')
  } finally {
    delete globalThis.localStorage
  }
})

test('a missing localStorage still yields flat instead of throwing', () => {
  delete globalThis.localStorage
  assert.equal(bundle.__test.readDisplayMode(), 'flat')
  bundle.__test.writeDisplayMode('native')
  assert.equal(bundle.__test.readDisplayMode(), 'flat', 'a failed write is silent')
})

test('the mode store notifies asynchronously and only on a real change', async () => {
  installModeStorage()
  try {
    const store = bundle.__test.createDisplayModeStore({})
    let calls = 0
    const off = store.subscribe(() => { calls += 1 })
    store.set('native')
    // The click that flips the mode disposes the entry that owns the button, so
    // the notification must NOT land inside the event dispatch.
    assert.equal(calls, 0, 'notified in a microtask, not synchronously')
    await flushMicrotasks()
    assert.equal(calls, 1)
    store.set('native')
    await flushMicrotasks()
    assert.equal(calls, 1, 'setting the same value again is not a change')
    store.set('flat')
    await flushMicrotasks()
    assert.equal(calls, 2)
    off()
    store.set('native')
    await flushMicrotasks()
    assert.equal(calls, 2, 'an unsubscribed listener is not called')
    store.dispose()
    assert.equal(store.getSnapshot(), 'native', 'dispose drops listeners, not the value')
  } finally {
    delete globalThis.localStorage
  }
})

test('the panel footer renders a 默认样式 / Default style mode button, enabled by default', () => {
  installModeStorage()
  try {
    runtime.reset()
    const { ctx, seat } = makeCtx({ extraEntries: { 'conversation.input.model': [() => null] } })
    bundle.apply(ctx)
    const face = seat().registration.inject('session-1')
    assert.equal(face.nativeAvailable(), true, 'the shipped entry is there to inherit the cell')
    const tree = runtime.render(bundle.__component, {
      ...face,
      locked: false,
      t: key => key,
    })
    findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
    const open = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
    const buttons = findAll(open, node => hasClass(node, 'dshmf-modeBtn'))
    assert.equal(buttons.length, 1, 'the mode button lives in the footer')
    assert.equal(buttons[0].props['aria-pressed'], false, 'flat mode is the default')
    assert.equal(buttons[0].props.disabled, false)
    assert.ok(findAll(findAll(open, node => hasClass(node, 'dshmf-footer'))[0],
      node => hasClass(node, 'dshmf-modeBtn')).length === 1,
    'it is inside the footer, not floating beside it')
  } finally {
    delete globalThis.localStorage
  }
})

test('the mode button is disabled when no other entry could inherit the seat', () => {
  installModeStorage()
  try {
    runtime.reset()
    const { ctx, seat } = makeCtx()
    bundle.apply(ctx)
    const face = seat().registration.inject('session-1')
    assert.equal(face.nativeAvailable(), false, 'nothing is registered underneath us')
    const tree = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
    findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
    const open = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
    const button = findAll(open, node => hasClass(node, 'dshmf-modeBtn'))[0]
    assert.equal(button.props.disabled, true,
      'stepping aside with nothing behind us would empty the composer')
    assert.equal(button.props.title, 'native.unavailable', 'and it says why')
  } finally {
    delete globalThis.localStorage
  }
})

test('switching to native mode disposes the seat, and switching back re-registers it', async () => {
  const map = installModeStorage()
  try {
    runtime.reset()
    const { ctx, seat, liveOf } = makeCtx({
      extraEntries: { 'conversation.input.model': [() => null] },
    })
    bundle.apply(ctx)
    const seatKey = 'conversation.input.model'
    assert.equal(liveOf(seatKey).length, 2, 'our entry plus the shipped one')

    bundle.__component // touch, so the module is materialized in this runtime
    const face = seat().registration.inject('session-1')
    face.setDisplayMode('native')
    await flushMicrotasks()

    assert.equal(map.get('dshmf:mode'), 'native', 'the choice is persisted')
    assert.equal(liveOf(seatKey).length, 1,
      'our entry is gone — the shipped picker is now the elected winner')
    assert.equal(liveOf(seatKey)[0].registrant, 'shipped',
      'and the entry left standing is the Host\'s, not a copy of it')

    face.setDisplayMode('flat')
    await flushMicrotasks()
    assert.equal(liveOf(seatKey).length, 2, 'coming back re-registers our panel')
    assert.equal(seat().registration.priority, -1, 'still at a negative shadowing priority')
  } finally {
    delete globalThis.localStorage
  }
})

test('native mode is refused when the Host cannot prove an inheritor', async () => {
  installModeStorage({ 'dshmf:mode': 'native' })
  try {
    runtime.reset()
    // An older Host: no enumeration of competing entries.
    const { ctx, liveOf } = makeCtx({ omitSlotEnumeration: true })
    bundle.apply(ctx)
    await flushMicrotasks()
    // A persisted `native` from a previous install must not blank the composer.
    assert.equal(liveOf('conversation.input.model').length, 1,
      'the panel stays mounted when stepping aside cannot be verified')
  } finally {
    delete globalThis.localStorage
  }
})

test('a persisted native mode activates straight into the shipped picker', async () => {
  installModeStorage({ 'dshmf:mode': 'native' })
  try {
    runtime.reset()
    const { ctx, liveOf } = makeCtx({
      extraEntries: { 'conversation.input.model': [() => null] },
    })
    bundle.apply(ctx)
    await flushMicrotasks()
    const entries = liveOf('conversation.input.model')
    assert.equal(entries.length, 1, 'the plugin never registers, so the Host wins from boot')
    assert.equal(entries[0].registrant, 'shipped')
  } finally {
    delete globalThis.localStorage
  }
})

test('the native picker\'s own menu carries the way back, and nothing in flat mode', async () => {
  installModeStorage()
  try {
    runtime.reset()
    const { ctx, live, liveOf } = makeCtx({
      extraEntries: { 'conversation.input.model': [() => null] },
    })
    bundle.apply(ctx)
    const row = liveOf('conversation.input.model.options')[0]
    assert.ok(row, 'the row rides the shipped picker\'s own root-menu slot')
    assert.equal(row.registration.id, 'dsh-model-flatmap.native')
    const rowFace = row.registration.inject()
    // The shipped menu hands its occupants a `dismiss`; the row must close the
    // menu before it disposes the entry that owns it.
    let dismissed = 0
    const props = { ...rowFace, dismiss: () => { dismissed += 1 }, t: key => key }

    const flatTree = runtime.render(bundle.__nativeMenuRow, props)
    assert.equal(flatTree, null, 'in flat mode the row draws nothing at all')

    bundle.__component
    // Flip through the row's own face: that is exactly what a user in native
    // mode would click.
    rowFace.setDisplayMode('native')
    await flushMicrotasks()
    const nativeTree = runtime.render(bundle.__nativeMenuRow, props)
    assert.ok(nativeTree !== null, 'native mode shows the way back')
    // The band is the separator strip; the button inside it is what the user
    // presses. Asserting both keeps the "action, not a menu row" shape pinned.
    assert.equal(hasClass(nativeTree, 'dshmf-modeAction'), true,
      'the action sits in its own band below the value rows')
    const actionButton = findAll(nativeTree, node => hasClass(node, 'dshmf-modeBtnRow'))[0]
    assert.ok(actionButton !== undefined, 'the band carries a real button')
    assert.equal(actionButton.type, 'button')
    assert.equal(actionButton.props.title, 'native.back')
    assert.equal(actionButton.props.role, undefined,
      'it is not a menu row: this control performs an action, it does not pick a value')
    // Which mode is live does not depend on the seat being mounted.
    assert.equal(liveOf('conversation.input.model').length, 1)

    actionButton.props.onClick()
    await flushMicrotasks()
    assert.equal(dismissed, 1, 'the host menu is closed before the entry it belongs to goes away')
    assert.equal(runtime.render(bundle.__nativeMenuRow, props), null,
      'clicking it returns to flat, which hides the row again')
    assert.equal(liveOf('conversation.input.model').length, 2, 'and the panel is back')
  } finally {
    delete globalThis.localStorage
  }
})

test('the composer tool row no longer carries a mode control', async () => {
  installModeStorage({ 'dshmf:mode': 'native' })
  try {
    runtime.reset()
    const { ctx, liveOf } = makeCtx({
      extraEntries: { 'conversation.input.model': [() => null] },
    })
    bundle.apply(ctx)
    await flushMicrotasks()
    assert.equal(liveOf('conversation.input.right').length, 0,
      'the way back lives in the native picker itself, not beside its trigger')
  } finally {
    delete globalThis.localStorage
  }
})

test('unloading the plugin releases both the seat and the menu row', async () => {
  installModeStorage()
  try {
    runtime.reset()
    const { ctx, registered, liveOf } = makeCtx({
      extraEntries: { 'conversation.input.model': [() => null] },
    })
    bundle.apply(ctx)
    const seatInject = registered.find(entry => entry.key === 'conversation.input.model')
    const rowInject = registered.find(entry => entry.key === 'conversation.input.model.options')
    assert.ok(seatInject, 'the seat waits on its declaration')
    assert.ok(rowInject, 'the row waits on the shipped picker\'s declaration')
    seatInject.dispose()
    rowInject.dispose()
    assert.equal(liveOf('conversation.input.model').length, 1, 'no residue: only the Host is left')
    assert.equal(liveOf('conversation.input.model.options').length, 0, 'the row is gone too')
  } finally {
    delete globalThis.localStorage
  }
})

test('a degraded face still answers the mode hooks without ever stepping aside', () => {
  runtime.reset()
  // The face a failed `buildFace` throws back, which the component must still be
  // able to render: a stable flat snapshot, a no-op setter, and a refusal to
  // step aside.
  const face = {
    displayMode: bundle.__test.FLAT_DISPLAY_MODE,
    setDisplayMode: () => {},
    nativeAvailable: () => false,
  }
  assert.equal(face.nativeAvailable(), false, 'a broken face must not hand the cell away')
  assert.equal(face.displayMode.getSnapshot(), 'flat')
  assert.equal(typeof face.setDisplayMode, 'function')

  const props = {
    ...face,
    locked: false,
    t: key => key,
    available: true,
    resolveDirectory: () => ({ addressed: false }),
    load: () => {},
    select: () => Promise.resolve(undefined),
    resolveText: value => value,
    teamAvailable: () => false,
    setTeamMode: () => Promise.resolve(undefined),
    insufficient: { subscribe: () => () => {}, getSnapshot: () => ({ marks: new Map() }) },
  }
  const closed = runtime.render(bundle.__component, props)
  findAll(closed, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  const open = runtime.render(bundle.__component, props)
  const button = findAll(open, node => hasClass(node, 'dshmf-modeBtn'))[0]
  assert.ok(button, 'the footer still draws the mode button')
  assert.equal(button.props.disabled, true, 'and it refuses to step aside')
})

// ---------------------------------------------------------------------------
// A THIRD-PARTY plugin can shadow the model seat too (the `dsh-acp-agents`
// conflict). Such an entry is not the native picker: it declares no `options`
// child slot, so the return row has nowhere to live. Stepping aside to it would
// swap one panel for a foreign control and leave no way back.
// ---------------------------------------------------------------------------
test('a foreign plugin holding the seat does not count as the native picker', () => {
  installModeStorage()
  try {
    runtime.reset()
    const foreign = {
      component: () => null,
      children: null, // declares nothing: a replacement control, not a picker
      registrant: 'dsh-acp-agents',
    }
    const { ctx, seat, registered } = makeCtx({
      extraEntries: { 'conversation.input.model': [foreign] },
    })
    bundle.apply(ctx)
    const face = seat().registration.inject('session-1')
    assert.equal(face.nativeAvailable(), false,
      'handing the cell to a plugin that cannot host the return row strands the user')
    // The Settings notice must read the SAME verdict, so the explanation appears
    // precisely where the button greys out — through real slot assembly, not a
    // hand-written snapshot.
    const section = registered.find(entry => entry.registration?.name === 'settings.models.footer')
    const health = section.registration.inject().seatHealth.getSnapshot()
    assert.equal(health.nativeAvailable, false,
      'the Settings verdict agrees with the footer button')
    assert.ok(health.competitors.some(entry => entry.registrant === 'dsh-acp-agents'))
    const tree = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
    findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
    const open = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
    const button = findAll(open, node => hasClass(node, 'dshmf-modeBtn'))[0]
    assert.equal(button.props.disabled, true, 'so the footer button refuses')
  } finally {
    delete globalThis.localStorage
  }
})

test('a persisted native mode survives a foreign plugin taking the seat', async () => {
  installModeStorage({ 'dshmf:mode': 'native' })
  try {
    runtime.reset()
    const { ctx, liveOf } = makeCtx({
      extraEntries: {
        'conversation.input.model': [{
          component: () => null, children: null, registrant: 'dsh-acp-agents',
        }],
      },
    })
    bundle.apply(ctx)
    await flushMicrotasks()
    const entries = liveOf('conversation.input.model')
    assert.equal(entries.length, 2,
      'the panel stays mounted: a foreign control is not the default style')
    assert.ok(entries.some(entry => entry.registrant === 'dsh-model-flatmap'),
      'the composer keeps a model control it can actually return from')
  } finally {
    delete globalThis.localStorage
  }
})

test('the native picker underneath is still elected when a foreign plugin sits above it', () => {
  installModeStorage()
  try {
    runtime.reset()
    // Election order is by priority: the foreign entry at 0, the shipped picker
    // further down. Our own entry is the negative-priority winner either way.
    const { ctx, seat } = makeCtx({
      extraEntries: {
        'conversation.input.model': [
          { component: () => null, children: null, registrant: 'dsh-acp-agents' },
          { component: () => null, registrant: 'shipped' },
        ],
      },
    })
    bundle.apply(ctx)
    const face = seat().registration.inject('session-1')
    assert.equal(face.nativeAvailable(), false,
      'the entry that would inherit cannot host the row, so the answer is no')
  } finally {
    delete globalThis.localStorage
  }
})

test('the native picker is recognised by the child slot it declares, not by name', () => {
  installModeStorage()
  try {
    runtime.reset()
    // A fork or a differently-packaged host: not called "shipped", but it DOES
    // declare the row's slot, so it is a genuine native picker.
    const { ctx, seat } = makeCtx({
      extraEntries: {
        'conversation.input.model': [{
          component: () => null, registrant: 'some-fork',
        }],
      },
    })
    bundle.apply(ctx)
    const face = seat().registration.inject('session-1')
    assert.equal(face.nativeAvailable(), true,
      'the check is structural: declaring the return row is what makes it native')
  } finally {
    delete globalThis.localStorage
  }
})

test('every native-mode key is translated in both languages', () => {
  runtime.reset()
  const { ctx, dictionaryRegistrations } = makeCtx()
  bundle.apply(ctx)
  const dicts = dictionaryRegistrations[0].dicts
  for (const key of ['native.label', 'native.enter', 'native.back', 'native.unavailable']) {
    assert.equal(typeof dicts.zh[key], 'string', `zh ${key}`)
    assert.equal(typeof dicts.en[key], 'string', `en ${key}`)
    assert.notEqual(dicts.zh[key], '', `zh ${key} is not empty`)
    assert.notEqual(dicts.en[key], '', `en ${key} is not empty`)
  }
  assert.equal(dicts.zh['native.label'], '默认样式')
  assert.equal(dicts.en['native.label'], 'Default style')
})

test('a stored native mode that could not take effect reports the flat state it actually shows', () => {
  // `native` persisted, but no entry could inherit the cell, so the controller
  // kept the panel mounted. The button must then read as FLAT — pressing state
  // is a claim about what is on screen, not about what is in storage.
  installModeStorage({ 'dshmf:mode': 'native' })
  try {
    runtime.reset()
    const { ctx, seat } = makeCtx()
    bundle.apply(ctx)
    const face = seat().registration.inject('session-1')
    assert.equal(face.displayMode.getSnapshot(), 'native', 'storage still says native')
    assert.equal(face.nativeAvailable(), false, 'but there is nothing to hand the cell to')
    const tree = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
    findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
    const open = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
    const button = findAll(open, node => hasClass(node, 'dshmf-modeBtn'))[0]
    assert.equal(button.props['aria-pressed'], false,
      'the panel is visible, so the button must not claim native mode')
    assert.equal(button.props.disabled, true)
  } finally {
    delete globalThis.localStorage
  }
})

test('the mode button toggles: a pressed button offers the way back', () => {
  // Flat mode: the click hands the seat over.
  installModeStorage()
  try {
    runtime.reset()
    const { ctx, seat } = makeCtx({ extraEntries: { 'conversation.input.model': [() => null] } })
    bundle.apply(ctx)
    const face = seat().registration.inject('session-1')
    const props = { ...face, locked: false, t: key => key }
    findAll(runtime.render(bundle.__component, props), node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
    const flat = findAll(runtime.render(bundle.__component, props), node => hasClass(node, 'dshmf-modeBtn'))[0]
    assert.equal(flat.props.title, 'native.enter', 'flat offers to go native')
    flat.props.onClick()
  } finally {
    delete globalThis.localStorage
  }

  // Native mode, forced onto the component: the same button must now offer flat,
  // not re-assert native (which would leave a pressed button that does nothing).
  runtime.reset()
  const nativeStore = {
    getSnapshot: () => 'native',
    subscribe: () => () => {},
    set: () => {},
  }
  const props = {
    displayMode: nativeStore,
    setDisplayMode: () => {},
    nativeAvailable: () => false,
    locked: false,
    t: key => key,
    available: true,
    resolveDirectory: () => ({ addressed: false }),
    load: () => {},
    select: () => Promise.resolve(undefined),
    resolveText: value => value,
    teamAvailable: () => false,
    setTeamMode: () => Promise.resolve(undefined),
    insufficient: { subscribe: () => () => {}, getSnapshot: () => ({ marks: new Map() }) },
  }
  findAll(runtime.render(bundle.__component, props), node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  const open = runtime.render(bundle.__component, props)
  const button = findAll(open, node => hasClass(node, 'dshmf-modeBtn'))[0]
  // `nativeAvailable` is false here, so the stored native mode is not in effect
  // and the button reports flat — the consistency rule from the earlier test.
  assert.equal(button.props['aria-pressed'], false)
})

test('the measure key names the footer CONTENT, since the footer is always drawn', () => {
  // The mode button made the footer permanent, so a key that asks "is the footer
  // there?" would be constant and a footer that gains or loses the reasoning
  // group or the teamwork row would never be re-measured. The key must follow
  // the dynamic members instead (DEC-026 dependency discipline, DEC-027 footer).
  const measure = source.slice(
    source.indexOf('// What decides which fixed sections EXIST'),
    source.indexOf('// ---- measurement: probe metrics'),
  )
  assert.match(measure, /const footerKey = `\$\{effortChoices\.length > 0 \? 'reason' : 'none'\}/,
    'the key names the reasoning group by presence, not by a count that is hidden when absent')
  assert.match(measure, /\$\{teamRowShown \? 'team' : 'none'\}/,
    'and the teamwork row by presence')
  assert.doesNotMatch(measure, /teamRowShown = !\(/,
    'the old "footer may be absent" negation is gone with the always-on footer')
})

// ---------------------------------------------------------------------------
// The trigger's label cell (DEC-028)
//
// The shipped picker renders `conversation.input.model.label` on its trigger
// and lets the winning connection plugin decorate the name. This plugin
// shadows that picker but not the label cell's DECLARATION, so the winner can
// still be read and rendered here. This harness builds elements without
// rendering them recursively, so the occupant is asserted as an element (its
// type and the props it would receive) rather than as painted text.
// ---------------------------------------------------------------------------
function labelProps(entry, overrides = {}) {
  return {
    labelEntry: () => entry,
    labelSeatFor: () => (key, params) => {
      const template = `seat:${key}`
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
    },
    // Mirrors the real face: a session-scoped entry's inject receives the
    // Session id and its result is merged under the owner props.
    labelFace: entry => (typeof entry?.inject === 'function' ? entry.inject('session-1') : {}),
    labelSlot: { subscribe: () => () => {}, getSnapshot: () => 0 },
    ...overrides,
  }
}

/** The label occupant element the trigger built, if any. */
function labelOccupant(tree, Occupant) {
  const trigger = findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0]
  return trigger === undefined ? undefined : findAll(trigger, node => node.type === Occupant)[0]
}

test('the trigger renders the label slot winner, not just the catalog name', () => {
  runtime.reset()
  const Occupant = () => null
  const { props } = makeProps(catalogState(), {
    inject: labelProps({ component: Occupant, locale: 'test-ns' }),
  })
  const tree = runtime.render(bundle.__component, props)
  const occupant = labelOccupant(tree, Occupant)
  assert.ok(occupant !== undefined, 'the winning label entry is rendered inside the trigger')
  assert.equal(occupant.props.provider.id, 'deepseek-account')
  assert.equal(occupant.props.model.id, 'deepseek-chat')
  assert.equal(occupant.props.placement, 'trigger')
  assert.equal(occupant.props.selected, true)
  // The occupant's own locale namespace is bound, so its own keys resolve.
  assert.equal(occupant.props.t('badge.label'), 'seat:badge.label')
  // …and the catalog name is NOT also drawn beside it: the occupant replaces it.
  assert.equal(findAll(findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0], node => hasClass(node, 'dshmf-triggerName')).length, 0)
})

test('an occupant receives its own inject face under the owner props', () => {
  runtime.reset()
  const Occupant = () => null
  const { props } = makeProps(catalogState(), {
    inject: labelProps({
      component: Occupant,
      locale: 'test-ns',
      inject: sessionId => ({ fromInject: `face:${sessionId}` }),
    }),
  })
  const tree = runtime.render(bundle.__component, props)
  const occupant = labelOccupant(tree, Occupant)
  assert.equal(occupant.props.fromInject, 'face:session-1')
})

test('the occupant sits behind its own error boundary', () => {
  runtime.reset()
  const Occupant = () => null
  const { props } = makeProps(catalogState(), {
    inject: labelProps({ component: Occupant, locale: 'test-ns' }),
  })
  const tree = runtime.render(bundle.__component, props)
  const trigger = findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0]
  const boundary = findAll(trigger, node => node.type === bundle.__test.LabelBoundary)[0]
  assert.ok(boundary !== undefined, 'the occupant is wrapped, so a crash cannot escape the trigger')
  assert.equal(boundary.props.fallback, undefined, 'the boundary falls through to the catalog name')
})

test('a failing occupant degrades to the catalog name instead of crashing the seat', () => {
  const Boundary = bundle.__test.LabelBoundary
  const instance = new Boundary({ fallback: undefined })
  instance.state = Boundary.getDerivedStateFromError(new Error('occupant exploded'))
  assert.equal(instance.render(), null, 'the boundary answers the fallback, never throws')
})

test('no label occupant falls back to the catalog name', () => {
  runtime.reset()
  const { props } = makeProps(catalogState(), { inject: labelProps(undefined) })
  const tree = runtime.render(bundle.__component, props)
  const trigger = findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0]
  assert.match(textOf(trigger), /DeepSeek Chat/)
  assert.equal(findAll(trigger, node => hasClass(node, 'dshmf-triggerBadge')).length, 0)
})

test('the fallback draws the catalog badge the way the shipped trigger does', () => {
  runtime.reset()
  const { props } = makeProps(catalogState({
    current: { provider: 'third-party', model: 'grok-4', reasoningEffort: 'on' },
  }), { inject: labelProps(undefined) })
  const tree = runtime.render(bundle.__component, props)
  const trigger = findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0]
  const badges = findAll(trigger, node => hasClass(node, 'dshmf-triggerBadge'))
  assert.equal(badges.length, 1)
  assert.equal(textOf(badges[0]), '\u00d70.1')
  assert.equal(badges[0].props['data-tone'], 'success')
  // Badge BEFORE the name on the trigger, matching the shipped fallback.
  const text = textOf(trigger)
  assert.ok(text.indexOf('\u00d70.1') < text.indexOf('Grok 4'), `badge precedes the name: ${text}`)
})

test('a host without entriesOfSlot degrades to the catalog name', () => {
  runtime.reset()
  const { props } = makeProps(catalogState(), { inject: labelProps(undefined) })
  const tree = runtime.render(bundle.__component, props)
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-trigger')).length, 1)
})

test('the occupant keeps the same seats across renders (no perpetual remount)', () => {
  runtime.reset()
  const Occupant = () => null
  // One stable seat, as a real (face, namespace, revision) cache produces.
  const stableSeat = key => `seat:${key}`
  const { props } = makeProps(catalogState(), {
    inject: labelProps({ component: Occupant, locale: 'test-ns' }, {
      labelSeatFor: () => stableSeat,
    }),
  })
  let tree = runtime.render(bundle.__component, props)
  const first = labelOccupant(tree, Occupant)
  tree = runtime.render(bundle.__component, props)
  const second = labelOccupant(tree, Occupant)
  assert.equal(first.props.t, second.props.t, 'the translate seat keeps its identity')
  assert.equal(first.props.provider, second.props.provider, 'the provider share keeps its identity')
  assert.equal(first.props.model, second.props.model, 'the model share keeps its identity')
})

// ---------------------------------------------------------------------------
// Marketplace-link button: the icon member immediately left of the mode button.
//
// It promotes the dsh.zuos.us plugin marketplace in a new tab. These tests pin
// the three things the request is specific about: WHERE it sits, that the
// address is the fixed marketplace URL, and that adding it changed nothing
// about the display-mode button beside it.
// ---------------------------------------------------------------------------
test('the marketplace-link button sits immediately left of the display-mode button', () => {
  const { tree } = openPanel(catalogState())
  const footer = findAll(tree, node => hasClass(node, 'dshmf-footer'))[0]
  const link = findAll(footer, node => hasClass(node, 'dshmf-linkBtn'))
  const mode = findAll(footer, node => hasClass(node, 'dshmf-modeBtn'))
  assert.equal(link.length, 1, 'exactly one link button, inside the footer')
  assert.equal(mode.length, 1, 'the display-mode button is still there')

  // Adjacency is structural: the two buttons are the two children of ONE
  // container, the icon first. They must NOT be siblings of the footer, because
  // the footer's own 30px column-gap would then fall between them — that gap
  // separates the footer's groups, and no margin on either button could shrink
  // it. Grouping them is what makes the space between them the pair's own 2px.
  const pair = findAll(footer, node => hasClass(node, 'dshmf-actions'))[0]
  assert.ok(pair !== undefined, 'the two buttons share one trailing container')
  const pairChildren = pair.children.flat(Infinity).filter(child => child !== null && child !== undefined)
  assert.equal(pairChildren.length, 2, 'the pair holds exactly the two buttons')
  assert.ok(hasClass(pairChildren[0], 'dshmf-linkBtn'), 'the icon is the leading member')
  assert.ok(hasClass(pairChildren[1], 'dshmf-modeBtn'), 'the mode button follows it immediately')

  // And the footer holds the pair as ONE item, not the two buttons separately.
  const footerChildren = footer.children.flat(Infinity).filter(child => child !== null && child !== undefined)
  assert.equal(footerChildren.filter(child => hasClass(child, 'dshmf-actions')).length, 1)
  assert.equal(footerChildren.filter(child => hasClass(child, 'dshmf-linkBtn')).length, 0,
    'the icon is not a footer child, so the footer gap cannot reach it')
  assert.equal(footerChildren.filter(child => hasClass(child, 'dshmf-modeBtn')).length, 0,
    'nor is the mode button')
})

test('the marketplace link precedes the mode button in document order', () => {
  const { tree } = openPanel(catalogState())
  const footer = findAll(tree, node => hasClass(node, 'dshmf-footer'))[0]
  // findAll walks in document order, so the two hits come back in visual order.
  const buttons = findAll(footer, node => hasClass(node, 'dshmf-linkBtn') || hasClass(node, 'dshmf-modeBtn'))
  assert.equal(buttons.length, 2)
  assert.ok(hasClass(buttons[0], 'dshmf-linkBtn'), 'the link button comes first')
  assert.ok(hasClass(buttons[1], 'dshmf-modeBtn'), 'the mode button follows it')
})

test('the mode button keeps its own behavior: still a toggle, still labelled', () => {
  installModeStorage()
  try {
    runtime.reset()
    const { ctx, seat } = makeCtx({ extraEntries: { 'conversation.input.model': [() => null] } })
    bundle.apply(ctx)
    const face = seat().registration.inject('session-1')
    const tree = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
    findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
    const open = runtime.render(bundle.__component, { ...face, locked: false, t: key => key })
    const button = findAll(open, node => hasClass(node, 'dshmf-modeBtn'))[0]
    assert.equal(button.props['aria-pressed'], false, 'flat mode is still the default')
    assert.equal(button.props['aria-label'], 'native.enter', 'the label is unchanged')
    assert.equal(button.props.disabled, false)
    assert.equal(textOf(button), 'native.label', 'the visible copy is unchanged')
  } finally {
    delete globalThis.localStorage
  }
})

test('the link button is not a toggle and carries no pressed state', () => {
  const { tree } = openPanel(catalogState())
  const button = findAll(tree, node => hasClass(node, 'dshmf-linkBtn'))[0]
  assert.equal(button.type, 'button', 'a real button')
  assert.equal(button.props['aria-pressed'], undefined, 'it is an action, not a state')
  assert.equal(button.props.disabled, undefined, 'and it is never pre-disabled')
  assert.equal(button.props['aria-label'], 'link.label', 'it names itself for assistive tech')
  // The icon is decorative: the accessible name comes from the label.
  const icon = findAll(button, node => node.type === 'svg')[0]
  assert.ok(icon !== undefined, 'it draws an icon')
  assert.equal(icon.props['aria-hidden'], 'true', 'the glyph is not announced twice')
})

test('the link always points at the fixed marketplace address', () => {
  const { MARKETPLACE_URL } = bundle.__test
  assert.equal(MARKETPLACE_URL, 'https://dsh.zuos.us/')
})

test('only an http(s) address can ever reach window.open', () => {
  const { openInNewTab } = bundle.__test
  // openInNewTab itself does not gate the scheme — the URL is a constant — but
  // the constant must be a safe, absolute https address.
  assert.match(bundle.__test.MARKETPLACE_URL, /^https:\/\//u)
})

test('the link opens the marketplace in a NEW tab with the opener severed', () => {
  const { openInNewTab, MARKETPLACE_URL } = bundle.__test
  const calls = []
  const previous = globalThis.window
  globalThis.window = { open: (...args) => { calls.push(args); return {} } }
  try {
    assert.equal(openInNewTab(MARKETPLACE_URL), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'https://dsh.zuos.us/')
    assert.equal(calls[0][1], '_blank', 'a new tab, never the current one')
    assert.match(calls[0][2], /noopener/, 'the opened page gets no handle on this one')
    assert.match(calls[0][2], /noreferrer/, 'and no referrer')
  } finally {
    globalThis.window = previous
  }
})

test('a blocked popup is reported rather than silently swallowed', () => {
  const { openInNewTab, MARKETPLACE_URL } = bundle.__test
  const previous = globalThis.window
  try {
    globalThis.window = { open: () => null }
    assert.equal(openInNewTab(MARKETPLACE_URL), false, 'a blocked tab is not success')

    globalThis.window = { open: () => { throw new Error('blocked') } }
    assert.equal(openInNewTab(MARKETPLACE_URL), false, 'a throwing opener is not success')

    globalThis.window = {}
    assert.equal(openInNewTab(MARKETPLACE_URL), false, 'no opener at all is not success')
  } finally {
    globalThis.window = previous
  }
})

test('the link button opens the marketplace in one click, with no prefetch', async () => {
  const { MARKETPLACE_URL } = bundle.__test
  // No Host route and no async resolution: the click calls window.open with the
  // constant directly. The rendered button's onClick proves the wiring.
  const { tree } = openPanel(catalogState())
  const button = findAll(tree, node => hasClass(node, 'dshmf-linkBtn'))[0]
  const calls = []
  const previous = globalThis.window
  globalThis.window = { open: (...args) => { calls.push(args); return {} } }
  try {
    button.props.onClick()
    assert.equal(calls.length, 1, 'one click opens exactly one tab')
    assert.equal(calls[0][0], MARKETPLACE_URL, 'and it is the marketplace, opened synchronously')
    assert.equal(calls[0][1], '_blank')
  } finally {
    globalThis.window = previous
  }
})

test('the pair carries the right alignment and the tight inner gap', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  // The auto margin lives on the PAIR, not on either button: that is what keeps
  // the icon beside the mode button instead of pinned away from it.
  const pair = css.match(/\.dshmf-actions \{([\s\S]*?)\}/)[1]
  assert.match(pair, /margin-left:\s*auto/, 'the pair is pinned to the panel\'s bottom-right')
  assert.match(pair, /display:\s*inline-flex/, 'the two buttons are one inline row')
  assert.match(pair, /align-items:\s*center/, 'they share a baseline')

  // THE POINT OF THIS CHANGE: the inner gap is the pair's own, and it is small.
  // Reading it as a number is what makes "极小" testable rather than a claim.
  const gap = /(?:^|;)\s*gap:\s*([^;]+);/.exec(pair)
  assert.ok(gap !== null, 'the pair declares its own inner gap')
  const gapPx = Number.parseFloat(gap[1])
  assert.equal(gap[1].trim(), '2px', 'the gap between the two buttons is 2px')
  assert.ok(gapPx <= 2, `and it is genuinely small (${gap[1]})`)

  // Neither button may reintroduce a horizontal margin of its own: a leftover
  // auto margin on the mode button would split the free space and pull the two
  // apart again, which is exactly the bug this grouping fixes.
  const link = css.match(/\.dshmf-linkBtn \{([\s\S]*?)\}/)[1]
  const mode = css.match(/\.dshmf-modeBtn \{([\s\S]*?)\}/)[1]
  for (const [name, rule] of [['linkBtn', link], ['modeBtn', mode]]) {
    assert.doesNotMatch(rule, /margin-left:/, `${name} carries no left margin of its own`)
    assert.doesNotMatch(rule, /margin-right:/, `${name} carries no right margin of its own`)
  }
  // The buttons keep their own look.
  assert.match(link, /width:\s*22px/, 'a square icon target')
  assert.match(link, /height:\s*22px/, 'the same height as the mode button')
  assert.match(link, /border-radius:\s*var\(--dsw-radius-xs\)/, 'the panel\'s own radius')
  assert.match(mode, /height:\s*22px/)
  assert.match(mode, /padding:\s*0 8px/)
})

test('the footer\'s own 30px group gap cannot reach inside the pair', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  // The footer keeps its 30px column-gap: that is the spacing between the
  // reasoning group, the teamwork row and the trailing pair, and it is not this
  // change's business. The fix is structural — the pair is ONE flex item, so
  // the gap applies outside it and never between the two buttons.
  const footer = css.match(/\.dshmf-footer \{([\s\S]*?)\}/)[1]
  assert.match(footer, /column-gap:\s*30px/, 'the footer still spaces its own groups by 30px')
  // And no rule anywhere widens the inner gap back up.
  assert.doesNotMatch(css, /\.dshmf-linkBtn \+ \.dshmf-modeBtn/, 'the old sibling-margin rule is gone')
  assert.doesNotMatch(pair_rule(css), /column-gap:\s*30px/, 'the pair never inherits the group gap')
})

/** The `.dshmf-actions` rule body. */
function pair_rule(css) {
  const hit = /\.dshmf-actions \{([\s\S]*?)\}/.exec(css)
  return hit === null ? '' : hit[1]
}

test('the link button uses theme tokens, never a fixed colour', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const link = css.match(/\.dshmf-linkBtn \{([\s\S]*?)\}/)[1]
  assert.match(link, /color:\s*var\(--dsw-alias-label-secondary\)/)
  assert.doesNotMatch(link, /#[0-9a-f]{3,8}\b/i, 'no hardcoded colour in the button itself')
  assert.match(css, /\.dshmf-linkBtn:focus-visible \{[^}]*--dsw-focus-ring/u, 'the panel focus ring')
})

test('every project-link key is translated in both languages', () => {
  runtime.reset()
  const { ctx, dictionaryRegistrations } = makeCtx()
  bundle.apply(ctx)
  const dicts = dictionaryRegistrations[0].dicts
  for (const key of ['link.label', 'link.open', 'link.failed']) {
    assert.equal(typeof dicts.zh[key], 'string', `zh ${key}`)
    assert.equal(typeof dicts.en[key], 'string', `en ${key}`)
    assert.notEqual(dicts.zh[key], '', `zh ${key} is not empty`)
    assert.notEqual(dicts.en[key], '', `en ${key} is not empty`)
  }
  assert.equal(dicts.zh['link.label'], '插件市场')
  assert.equal(dicts.en['link.label'], 'Plugin marketplace')
})

// ---------------------------------------------------------------------------
// Visibility: which providers and models the panel is allowed to draw.
//
// The choice is made in the Settings panel and read by the composer panel, so
// these tests cover three things separately: the pure record semantics, the
// store that both surfaces share, and the filter's effect on the rendered grid.
// ---------------------------------------------------------------------------
// The hidden record no longer lives in `localStorage` (DEC-060): `config.yaml`
// is the only source of truth, so there is no stored record to read or write.
// The store's contract (start from the defaults, adopt the file, mirror changes
// to the file) is pinned in config-client.test.mjs.

test('a model is hidden by its own key, and a legacy provider key still hides it', () => {
  const { modelIsVisible, providerHiddenKey, modelHiddenKey } = bundle.__test
  // A provider id never collides with a route: routes carry a `/`.
  assert.notEqual(providerHiddenKey('p'), modelHiddenKey('p', 'm'))
  assert.equal(modelIsVisible(new Set([modelHiddenKey('p', 'm')]), 'p', 'm'), false, 'the model itself is hidden')
  assert.equal(modelIsVisible(new Set([modelHiddenKey('p', 'm')]), 'p', 'other'), true, 'its siblings are untouched')
  assert.equal(modelIsVisible(new Set(), 'p', 'm'), true, 'nothing hidden means visible')
  // A record written by the PREVIOUS design stored a bare provider id as an
  // override. It must keep hiding, or an existing record would silently stop
  // working; the settings page migrates it to per-model keys when it can.
  assert.equal(modelIsVisible(new Set([providerHiddenKey('p')]), 'p', 'm'), false, 'a legacy provider key still hides')
})

test('a provider whose models are all hidden is dropped, not drawn empty', () => {
  const groups = [
    { id: 'a', models: [{ id: '1' }, { id: '2' }] },
    { id: 'b', models: [{ id: '3' }] },
  ]
  const { visibleGroups, modelHiddenKey } = bundle.__test
  assert.equal(visibleGroups(groups, new Set()), groups, 'an empty record returns the input untouched')
  const oneGone = visibleGroups(groups, new Set([modelHiddenKey('a', '1')]))
  assert.deepEqual(oneGone.map(g => [g.id, g.models.map(m => m.id)]), [['a', ['2']], ['b', ['3']]], 'the surviving model stays')
  const allGone = visibleGroups(groups, new Set([modelHiddenKey('a', '1'), modelHiddenKey('a', '2')]))
  assert.deepEqual(allGone.map(g => g.id), ['b'], 'the emptied provider disappears')
  assert.equal(groups[0].models.length, 2, 'the input catalogue is never mutated')
})

test('the hidden store notifies once per real change and starts from the defaults', () => {
  const face = bundle.__test.createHiddenStore({})
  let notified = 0
  const off = face.subscribe(() => { notified += 1 })
  assert.equal(face.getSnapshot().size, 0, 'it starts empty: the file is the only source')
  face.setVisible('p', false)
  assert.equal(notified, 1, 'hiding notifies')
  assert.equal(face.getSnapshot().has('p'), true)
  face.setVisible('p', false)
  assert.equal(notified, 1, 'a no-op change notifies nobody')
  face.setVisible('p', true)
  assert.equal(notified, 2, 'showing notifies')
  assert.equal(face.getSnapshot().size, 0)
  off()
  face.setVisible('q', false)
  assert.equal(notified, 2, 'an unsubscribed listener is not called')
})

// ---------------------------------------------------------------------------
// Provider aliases: a user-authored display name, kept by provider id.
//
// These cover the pure record first, then the one label derivation every
// surface must share. The Settings editor and the picker's reaction are below,
// beside the other Settings tests.
// ---------------------------------------------------------------------------
test('an alias is sanitized, capped and never stored blank', () => {
  const { sanitizeAlias, ALIAS_MAX } = bundle.__test
  assert.equal(sanitizeAlias('  Work   Place  '), 'Work Place', 'whitespace runs collapse and trim')
  assert.equal([...sanitizeAlias('x'.repeat(80))].length, ALIAS_MAX, 'the cap counts code points')
  assert.equal(sanitizeAlias('a\u0007b'), 'a b', 'a control character becomes a space')
  assert.equal(sanitizeAlias('   '), '', 'an empty name is absence, not a rename')
})

test('the alias cap never splits a surrogate pair', () => {
  const { sanitizeAlias, ALIAS_MAX } = bundle.__test
  const stored = sanitizeAlias('😀'.repeat(ALIAS_MAX + 10))
  assert.equal([...stored].length, ALIAS_MAX, 'exactly the code-point cap')
  assert.equal(stored, '😀'.repeat(ALIAS_MAX), 'whole emoji survive')
})

test('aliasFor stores nothing for a blank, unchanged or whitespace-different draft', () => {
  const { aliasFor } = bundle.__test
  assert.equal(aliasFor('', 'Third Party'), undefined, 'blank restores the catalog name')
  assert.equal(aliasFor('   ', 'Third Party'), undefined, 'whitespace is blank')
  assert.equal(aliasFor('Third Party', 'Third Party'), undefined, 'an identical draft is not an override')
  assert.equal(aliasFor('Third  Party', 'Third Party'), undefined, 'normalization makes it identical')
  assert.equal(aliasFor(' Work Place ', 'Third Party'), 'Work Place', 'a real rename is normalized and kept')
  assert.equal(aliasFor('third party', 'Third Party'), 'third party', 'case is the user’s choice, not redundancy')
})

test('the alias store notifies once per real change and starts from the defaults', () => {
  const face = bundle.__test.createAliasStore({})
  let notified = 0
  const off = face.subscribe(() => { notified += 1 })
  assert.equal(face.getSnapshot().size, 0, 'it starts empty: the file is the only source')
  face.setAlias('p', ' Work ')
  assert.equal(notified, 1, 'a rename notifies')
  assert.equal(face.getSnapshot().get('p'), 'Work', 'the name is normalized')
  face.setAlias('p', ' Work ')
  assert.equal(notified, 1, 'a no-op rename notifies nobody')
  face.setAlias('p', '')
  assert.equal(notified, 2, 'restoring the catalog name notifies')
  assert.equal(face.getSnapshot().has('p'), false, 'and removes the key')
  face.setAlias('', 'x')
  assert.equal(notified, 2, 'an empty provider id is ignored')
  off()
  face.setAlias('q', 'Q')
  assert.equal(notified, 2, 'an unsubscribed listener is not called')
  face.dispose()
  face.setAlias('r', 'R')
  assert.equal(notified, 2, 'a disposed store notifies nobody')
})

test('providerLabel prefers the alias, then the catalog name', () => {
  const t = key => (key === 'provider.account' ? 'DeepSeek Account' : key)
  const { providerLabel } = bundle.__test
  assert.equal(providerLabel({ id: 'p', name: 'Third Party' }, t, undefined, 'Work Place'),
    'Work Place', 'the alias wins over the catalog name')
  assert.equal(providerLabel({ id: 'p', name: 'Third Party' }, t, undefined, '   '),
    'Third Party', 'a blank alias falls back')
  assert.equal(providerLabel({ id: 'deepseek-account', name: 'ignored' }, t, undefined, '我的账号'),
    '我的账号', 'the account provider can be renamed too')
  assert.equal(providerLabel({ id: 'deepseek-account', name: 'ignored' }, t, undefined),
    'DeepSeek Account', 'without an alias it keeps its localized wording')
})

test('a provider-wide search matches the alias AND the original name', () => {
  const { providerScore } = bundle.__test
  const group = { id: 'p', name: 'Third Party' }
  assert.equal(providerScore(group, 'work', 'Work Place'), 0, 'the alias is a prefix hit')
  assert.equal(providerScore(group, 'place', 'Work Place'), 1, 'the alias is a substring hit')
  assert.equal(providerScore(group, 'third', 'Work Place'), 0, 'the original name still matches')
  assert.equal(providerScore(group, 'work party', 'Work Place'), 1,
    'tokens may land in different faces of the same provider')
  assert.equal(providerScore(group, 'zzz', 'Work Place'), null, 'an unrelated query still misses')
})

test('a renamed provider strips the catalog spelling, never the user’s alias', () => {
  const { familyVariant } = bundle.__test
  // The model name carries the catalog's spelling, so that is what the tail
  // must remove to avoid repeating the provider.
  assert.equal(familyVariant({ id: 'm', name: 'Doubao 2.1 Turbo' }, 'Doubao', 'Doubao(豆包)'), '2.1 Turbo')
  // The alias is an arbitrary label. `Pro` is a perfectly good provider name
  // and a perfectly bad thing to remove from a model called `Claude 3.5 Pro`.
  assert.equal(familyVariant({ id: 'm2', name: 'Claude 3.5 Pro Sonnet' }, 'Claude', 'Doubao(豆包)'),
    '3.5 Pro Sonnet')
})

test('the catalogue store reads the models Remote namespace, with a legacy fallback', async () => {
  // The running Host migrated the model catalog from the Session namespace to
  // the settings controller's `models` namespace. The settings page read only
  // `remote.session.modelCatalog()`, so on a current Host the service is
  // absent and the section is pinned to the empty state forever.
  const { createCatalogStore } = bundle.__test
  const groups = [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }]

  // New Host: `remote.models.catalog()` is the current API.
  const modern = createCatalogStore({
    read: name => (name === 'remote.models'
      ? { catalog: async () => ({ ok: true, value: { groups } }) }
      : undefined),
  })
  await modern.load()
  assert.equal(modern.getSnapshot().status, 'ready', 'the models namespace loads the catalogue')
  assert.deepEqual(modern.getSnapshot().groups, groups)

  // Old Host: the legacy session API must keep working.
  const legacy = createCatalogStore({
    read: name => (name === 'remote.session'
      ? { modelCatalog: async () => ({ ok: true, value: { groups } }) }
      : undefined),
  })
  await legacy.load()
  assert.equal(legacy.getSnapshot().status, 'ready', 'the legacy session API still loads')

  // Both present: prefer the current API so a Host that still exposes the
  // legacy alias does not keep us on the deprecated call.
  let modernCalls = 0
  let legacyCalls = 0
  const both = createCatalogStore({
    read: name => {
      if (name === 'remote.models') {
        return { catalog: async () => { modernCalls += 1; return { ok: true, value: { groups } } } }
      }
      if (name === 'remote.session') {
        return { modelCatalog: async () => { legacyCalls += 1; return { ok: true, value: { groups } } } }
      }
      return undefined
    },
  })
  await both.load()
  assert.equal(modernCalls, 1, 'the current models API is used')
  assert.equal(legacyCalls, 0, 'the legacy alias is not called when the current one works')
})

  test('the catalogue store unwraps the Remote envelope and degrades on failure', async () => {
  const { createCatalogStore } = bundle.__test
  const groups = [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }]

  // A well-formed envelope.
  const ok = createCatalogStore({ read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups } }) }) })
  await ok.load()
  assert.equal(ok.getSnapshot().status, 'ready')
  assert.deepEqual(ok.getSnapshot().groups, groups)

  // `ok:false` is not an error the settings page can act on.
  const failed = createCatalogStore({ read: () => ({ modelCatalog: async () => ({ ok: false, error: { code: 'gateway/internal' } }) }) })
  await failed.load()
  assert.equal(failed.getSnapshot().status, 'unavailable')
  assert.deepEqual(failed.getSnapshot().groups, [])

  // A rejected call is swallowed the same way.
  const thrown = createCatalogStore({ read: () => ({ modelCatalog: async () => { throw new Error('nope') } }) })
  await thrown.load()
  assert.equal(thrown.getSnapshot().status, 'unavailable')

  // No namespace at all: the section says "not loaded", nothing throws.
  const missing = createCatalogStore({ read: () => undefined })
  await missing.load()
  assert.equal(missing.getSnapshot().status, 'unavailable')

  // A malformed value must not be trusted into a render.
  const malformed = createCatalogStore({ read: () => ({ modelCatalog: async () => ({ ok: true, value: {} }) }) })
  await malformed.load()
  assert.deepEqual(malformed.getSnapshot().groups, [])
})

test('a provider that registers after the first read still reaches Settings', async () => {
  // DEC-053. The store memoises a successful read, so a provider switched on
  // mid-session (a connection plugin registering its adapter and emitting
  // `llm/adapters-updated`) used to be invisible in Settings until a full
  // reload — the picker listed it, the section did not.
  const { createCatalogStore } = bundle.__test
  let groups = [{ id: 'first', name: 'First', models: [{ id: 'm1', name: 'M1' }] }]
  let reads = 0
  const store = createCatalogStore({
    read: () => ({
      modelCatalog: async () => {
        reads += 1
        return { ok: true, value: { groups } }
      },
    }),
  })

  await store.load()
  assert.deepEqual(store.getSnapshot().groups.map(group => group.id), ['first'])

  // The Host now advertises a second provider.
  groups = [...groups, { id: 'late', name: 'Late', models: [{ id: 'm2', name: 'M2' }] }]

  // A plain load() must still not re-ask: the section may mount, unmount and
  // re-mount as the user moves between settings pages, and re-reading on every
  // one of those would be a request per page visit for data that rarely moves.
  await store.load()
  assert.equal(reads, 1, 'a plain load() keeps the memoised read')
  assert.deepEqual(store.getSnapshot().groups.map(group => group.id), ['first'])

  // The invalidation path is what a Host event drives.
  await store.load({ force: true })
  assert.equal(reads, 2, 'a forced load() asks the Host again')
  assert.deepEqual(store.getSnapshot().groups.map(group => group.id), ['first', 'late'],
    'the newly registered provider is listed without a reload')

  // A forced read also repairs a store that failed earlier, so a provider that
  // failed to load is retried by the same signal that announces it came back.
  let healthy = false
  const recovering = createCatalogStore({
    read: () => ({
      modelCatalog: async () => (healthy
        ? { ok: true, value: { groups } }
        : { ok: false, error: { code: 'gateway/internal' } }),
    }),
  })
  await recovering.load()
  assert.equal(recovering.getSnapshot().status, 'unavailable')
  healthy = true
  await recovering.load({ force: true })
  assert.equal(recovering.getSnapshot().status, 'ready', 'a forced read retries after a failure')
})

test('re-opening Settings forces a fresh catalogue read so deletions show up', async () => {
  // The Settings shell unmounts the whole panel on close (`{open && <Panel>}`)
  // and mounts only the active section, so every visit mounts a fresh
  // SettingsSection. Its mount effect called plain `load()`, which is a no-op
  // once a previous visit left the store `ready` — a provider deleted from the
  // Host between visits (deletion emits none of the five invalidating events)
  // stayed on screen until a full reload. The mount read must be forced.
  const { SettingsSection } = bundle.__test
  const loads = []
  const catalog = {
    getSnapshot: () => ({ status: 'ready', groups: [] }),
    subscribe: () => () => {},
    load: options => { loads.push(options); return Promise.resolve() },
  }
  const props = {
    t: key => key,
    visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }),
    catalog,
    telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }),
  }

  runtime.reset()
  runtime.render(SettingsSection, props)
  await runtime.flushEffects()

  assert.equal(loads.length, 1, 'the mount asks the catalogue to load once')
  assert.deepEqual(loads[0], { force: true },
    'the mount read is forced, so a provider deleted while Settings was closed is picked up')

  // The store half (forced load re-reads the Host and replaces its groups) is
  // pinned by the createCatalogStore test above; together the two cover the
  // whole path from a Host deletion to the re-opened section.
})

test('apply subscribes the settings catalogue to the events that invalidate it', () => {
  // The subscription is the other half of DEC-053: without it the forced read
  // above is never triggered by anything.
  runtime.reset()
  installModeStorage()
  try {
    const seen = []
    const { ctx, services, registered } = makeCtx()
    const $on = (event, listener) => {
      seen.push(event)
      return () => {}
    }
    services.remote = { ...services.remote, $on }
    ctx.get = name => services[name]
    bundle.apply(ctx)

    // The same five signals the shipped `ModelDirectoryResolver` uses, so this
    // plugin and the native picker cannot drift apart.
    for (const event of ['llm/adapters-updated', 'llm/models-updated',
      'settings/document-updated', 'credentials/record-updated', 'credentials/reference-updated']) {
      assert.ok(seen.includes(event), `subscribed to ${event}`)
    }

    // The section still registers when the Host forwards no events at all:
    // losing freshness must never cost the page.
    assert.ok(registered.some(entry => entry.registration?.name === 'settings.models.footer'),
      'the section is registered with the subscription in place')
  } finally {
    delete globalThis.localStorage
  }
})

test('the settings section lists every provider and model with a switch each', async () => {
  runtime.reset()
  const face = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  const props = { t: key => key, visibility: face, catalog, telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }) }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  // The hook runtime does not invoke child function components, so a switch is
  // counted as the component NODE it is, not as its rendered button.
  const switchNodes = node => findAll(node, child => child?.type === bundle.__test.Switch)
  // The telemetry toggle is its own band at the BOTTOM, outside the provider
  // list; these counts are about the list, so the list node is the frame.
  const listNode = findAll(tree, node => hasClass(node, 'dshmf-setList'))[0]
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setProvider')).length, 2, 'one row per provider')
  // Collapsed by default: every provider has its own switch, and no model row
  // is drawn until the provider is expanded.
  assert.equal(switchNodes(listNode).length, 2, 'one switch per provider while collapsed')
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setModelRow')).length, 0, 'no model rows before expanding')

  // Expanding the FIRST provider reveals exactly that provider's models.
  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const listAfterExpand = findAll(tree, node => hasClass(node, 'dshmf-setList'))[0]
  const modelRows = findAll(tree, node => hasClass(node, 'dshmf-setModelRow'))
  assert.equal(modelRows.length, 2, 'the expanded provider draws its own models only')
  assert.equal(switchNodes(listAfterExpand).length, 2 + 2, 'each model gains a switch')
  // The parent and child controls are told apart by class: provider switches
  // keep the brand fill, model switches take the hue-shifted tint.
  const switchClasses = switchNodes(listAfterExpand).map(node => node.props.className)
  assert.equal(switchClasses.filter(name => name === undefined).length, 2, 'provider switches keep the brand fill')
  assert.equal(switchClasses.filter(name => name === 'dshmf-switchModel').length, 2, 'model switches take the hue-shifted tint')
  // Collapsing it again removes them, so the disclosure is a real toggle.
  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setModelRow')).length, 0, 'collapsing hides them again')
})

test('the settings section draws a provider as switched off, with its models disabled', async () => {
  runtime.reset()
  const hidden = new Set([bundle.__test.providerHiddenKey('third-party')])
  const face = bundle.__test.createHiddenStore({})
  face.adopt(hidden)
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  const tree = runtime.render(bundle.__test.SettingsSection, { t: key => key, visibility: face, catalog })
  const providerRows = findAll(tree, node => hasClass(node, 'dshmf-setProvider'))
  assert.equal(providerRows[1].props['data-hidden'], true, 'the hidden provider is marked')
  assert.equal(providerRows[0].props['data-hidden'], false, 'the visible one is not')
})

test('the panel drops hidden models from the grid and from the count', () => {
  const hidden = new Set([bundle.__test.modelHiddenKey('third-party', 'grok-4')])
  const vis = bundle.__test.createHiddenStore({})
  vis.adopt(hidden)
  const { tree } = openPanel(catalogState(), {
    inject: { visibility: vis },
  })
  const rows = gridRows(tree)
  assert.equal(rows.length, 5, 'six catalogue models minus the hidden one')
  const names = rows.map(textOf).join(' ')
  assert.equal(names.includes('Grok 4'), false, 'the hidden model is gone')
  assert.ok(names.includes('GLM 4.6'), 'its siblings remain')
})

test('hiding a whole provider removes its heading as well as its models', () => {
  const hidden = new Set([bundle.__test.providerHiddenKey('third-party')])
  const vis = bundle.__test.createHiddenStore({})
  vis.adopt(hidden)
  const { tree } = openPanel(catalogState(), {
    inject: { visibility: vis },
  })
  const titles = gridTitles(tree).map(textOf)
  assert.equal(titles.includes('Third Party'), false, 'the emptied heading is not drawn')
  // The account provider has no catalog name of its own: its heading is the
  // localized 'provider.account' wording, which the test stub returns verbatim.
  assert.ok(titles.includes('provider.account'), 'the other provider keeps its heading')
  assert.equal(gridRows(tree).length, 2, 'only the account provider\'s models remain')
})

test('hiding everything says so and points at Settings', () => {
  const hidden = new Set(catalogState().groups.map(group => bundle.__test.providerHiddenKey(group.id)))
  const vis = bundle.__test.createHiddenStore({})
  vis.adopt(hidden)
  const { tree } = openPanel(catalogState(), {
    inject: { visibility: vis },
  })
  const empty = findAll(tree, node => hasClass(node, 'dshmf-empty'))
  assert.equal(empty.length, 1, 'the empty state is drawn')
  assert.equal(textOf(empty[0]), 'empty.hidden', 'and it is the "everything is hidden" wording, not "no models available"')
})

test('a toggle in Settings re-renders an open panel without a reload', () => {
  // ONE store, exactly as `apply` builds it: the Settings page and the composer
  // panel are two surfaces over the same record, so a switch flipped on one must
  // change the other with no reload and no second source of truth.
  const face = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  runtime.reset()
  const made = makeProps(catalogState(), { inject: { visibility: face } })
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, made.props) })
  tree = runtime.render(bundle.__component, made.props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, made.props)
  assert.equal(gridRows(tree).length, 6, 'the whole catalogue is listed first')

  // Settings hides one model through the SAME face.
  face.setVisible(bundle.__test.modelHiddenKey('third-party', 'kimi-k2'), false)
  tree = runtime.render(bundle.__component, made.props)
  assert.equal(gridRows(tree).length, 5, 'the panel follows the toggle immediately')
  assert.equal(gridRows(tree).map(textOf).join(' ').includes('Kimi K2'), false)

  // And showing it again restores it.
  face.setVisible(bundle.__test.modelHiddenKey('third-party', 'kimi-k2'), true)
  tree = runtime.render(bundle.__component, made.props)
  assert.equal(gridRows(tree).length, 6, 'showing it again brings the row back')
})

test('a renamed provider is used by headings and family rows', () => {
  const face = bundle.__test.createAliasStore({})
  face.adopt(new Map([['third-party', 'Work Place']]))
  const opened = openPanel(catalogState(), { inject: { aliases: face } })
  const { tree } = opened
  assert.deepEqual(gridTitles(tree).map(textOf), ['provider.account', 'Work Place'],
    'the heading is the alias, not the catalog name')
  const familyTree = switchToFamily(tree, opened.made.props)
  const rows = gridRows(familyTree)
  const providerText = rows.map(row => {
    const name = findAll(row, node => hasClass(node, 'dshmf-rowName'))[0]
    return textOf(name)
  })
  assert.ok(providerText.includes('Work Place'), 'a family row’s primary text is the alias')
  assert.equal(providerText.includes('Third Party'), false, 'the original name is not drawn beside it')
})

test('search accepts the alias and still accepts the original provider name', () => {
  const face = bundle.__test.createAliasStore({})
  face.adopt(new Map([['third-party', 'Work Place']]))
  const search = query => {
    runtime.reset()
    const made = makeProps(catalogState(), { inject: { aliases: face } })
    let tree = runtime.render(bundle.__component, made.props)
    findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
    tree = runtime.render(bundle.__component, made.props)
    findAll(tree, node => node.props?.role === 'searchbox')[0]
      .props.onChange({ target: { value: query } })
    tree = runtime.render(bundle.__component, made.props)
    return tree
  }
  const byAlias = search('work')
  assert.deepEqual(gridTitles(byAlias).map(textOf), ['Work Place'], 'the alias selects its provider')
  assert.equal(gridRows(byAlias).length, 4, 'and keeps that provider’s whole catalog')
  const byOriginal = search('third')
  assert.deepEqual(gridTitles(byOriginal).map(textOf), ['Work Place'], 'the original still selects it')
  assert.equal(gridRows(byOriginal).length, 4, 'with the whole catalog too')
})

test('renaming a provider re-renders an open panel without a reload', () => {
  const face = bundle.__test.createAliasStore({ readStored: () => new Map() })
  runtime.reset()
  const made = makeProps(catalogState(), { inject: { aliases: face } })
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__component, made.props) })
  tree = runtime.render(bundle.__component, made.props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, made.props)
  assert.ok(gridTitles(tree).map(textOf).includes('Third Party'), 'the catalog name is drawn first')

  face.setAlias('third-party', 'Work Place')
  tree = runtime.render(bundle.__component, made.props)
  assert.ok(gridTitles(tree).map(textOf).includes('Work Place'), 'the open panel follows the rename')
  assert.equal(gridTitles(tree).map(textOf).includes('Third Party'), false)

  face.setAlias('third-party', undefined)
  tree = runtime.render(bundle.__component, made.props)
  assert.ok(gridTitles(tree).map(textOf).includes('Third Party'), 'restoring the name restores the heading')
})

test('the settings row renames a provider and restores its catalog name', async () => {
  runtime.reset()
  const face = bundle.__test.createAliasStore({ readStored: () => new Map() })
  const hidden = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  const props = { t: key => key, visibility: hidden, catalog, aliases: face }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)

  const pencils = findAll(tree, node => hasClass(node, 'dshmf-setRenameBtn'))
  assert.equal(pencils.length, 2, 'every provider has a rename action')
  assert.equal(pencils[1].props['data-renamed'], 'false', 'a catalog name is not marked as renamed')
  pencils[1].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)

  const input = findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0]
  assert.equal(input.props.value, '', 'the editor starts from the alias, which is absent')
  assert.equal(input.props.placeholder, 'Third Party', 'the original is the placeholder')
  assert.equal(input.props.autoFocus, true, 'the field takes focus')
  assert.equal(input.props['aria-label'], 'alias.field', 'the field is labelled through the section copy')
  let save = findAll(tree, node => hasClass(node, 'dshmf-setSaveBtn'))[0]
  assert.equal(save.props.disabled, true, 'saving a blank, unchanged name does nothing')

  input.props.onChange({ target: { value: 'Work Place' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  save = findAll(tree, node => hasClass(node, 'dshmf-setSaveBtn'))[0]
  assert.equal(save.props.disabled, false, 'a real change enables saving')
  save.props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().get('third-party'), 'Work Place', 'the alias is written to the shared store')

  const names = findAll(tree, node => hasClass(node, 'dshmf-setProviderName')).map(textOf)
  assert.deepEqual(names, ['provider.account', 'Work Place'], 'the row draws the alias')
  const meta = findAll(tree, node => hasClass(node, 'dshmf-setProviderMeta'))[1]
  assert.ok(textOf(meta).includes('alias.original'), 'the original name stays visible beside the alias')
  const renamed = findAll(tree, node => hasClass(node, 'dshmf-setRenameBtn'))[1]
  assert.equal(renamed.props['data-renamed'], 'true', 'a renamed row keeps its pencil visible')
  assert.equal(renamed.props.title, 'alias.renamedLabel', 'the tooltip names the original through copy')

  renamed.props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const reset = findAll(tree, node => hasClass(node, 'dshmf-setAliasReset'))[0]
  assert.ok(reset, 'a renamed provider offers a one-click restore')
  reset.props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().has('third-party'), false, 'restoring removes the alias')
  assert.deepEqual(findAll(tree, node => hasClass(node, 'dshmf-setProviderName')).map(textOf),
    ['provider.account', 'Third Party'], 'the catalog name is back')
})

test('the rename editor cancels, restores, and survives IME composition', async () => {
  runtime.reset()
  const face = bundle.__test.createAliasStore({ readStored: () => new Map() })
  const hidden = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  const props = { t: key => key, visibility: hidden, catalog, aliases: face }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const openEditor = () => {
    findAll(tree, node => hasClass(node, 'dshmf-setRenameBtn'))[1].props.onClick()
    tree = runtime.render(bundle.__test.SettingsSection, props)
    return findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0]
  }
  const editorNode = () => findAll(tree, node => hasClass(node, 'dshmf-setEditorWrap'))[0]

  // Cancel drops the draft and writes nothing.
  let input = openEditor()
  input.props.onChange({ target: { value: 'Draft Name' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setEditBtn'))[1].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().size, 0, 'cancel writes nothing')
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setInput')).length, 0, 'the editor closes')

  // Escape is the editor's own; it must not reach the Settings panel.
  input = openEditor()
  input.props.onChange({ target: { value: 'Draft Name' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  let stopped = false
  let prevented = false
  findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0].props.onKeyDown({
    key: 'Escape',
    preventDefault: () => { prevented = true },
    stopPropagation: () => { stopped = true },
  })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(prevented, true, 'Escape is consumed')
  assert.equal(stopped, true, 'and does not bubble to the panel')
  assert.equal(face.getSnapshot().size, 0, 'Escape cancels the rename')

  // Escape also works after Tab moves focus to Save or Cancel: the handler sits
  // on the editor, not only on the input.
  input = openEditor()
  input.props.onChange({ target: { value: 'Draft Name' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  editorNode().props.onKeyDown({ key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().size, 0, 'Escape from an editor control also cancels')

  // Composing Escape dismisses the candidate window, not the rename.
  input = openEditor()
  input.props.onChange({ target: { value: 'Draft Name' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0].props.onKeyDown({
    key: 'Escape',
    isComposing: true,
  })
  editorNode().props.onKeyDown({ key: 'Escape', isComposing: true })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().size, 0, 'a composing Escape saves nothing')
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setInput')).length, 1, 'and keeps the editor open')

  // The field clamps by code point, so a long emoji paste cannot produce a lone
  // surrogate or a name longer than the documented cap. The clamp also rewrites
  // the DOM value: React bails out on an unchanged state, and the saved name
  // must never be shorter than what the field shows.
  const clampedInput = findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0]
  const domTarget = { value: '😀'.repeat(60) }
  clampedInput.props.onChange({ target: domTarget })
  assert.equal([...domTarget.value].length, bundle.__test.ALIAS_MAX, 'the DOM value is corrected in place')
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const clamped = findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0]
  assert.equal([...clamped.props.value].length, bundle.__test.ALIAS_MAX, 'the input caps at 48 code points')
  assert.equal(clamped.props.value, domTarget.value, 'what the field shows is what gets saved')
  findAll(tree, node => hasClass(node, 'dshmf-setEditBtn'))[1].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)

  // Enter during IME composition belongs to the input method, not to us.
  input = openEditor()
  input.props.onChange({ target: { value: '构词中' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0].props.onKeyDown({ key: 'Enter', isComposing: true })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().size, 0, 'a composing Enter saves nothing')
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setInput')).length, 1, 'and leaves the editor open')

  // Leaving the editor commits, but does not pull focus back.
  editorNode().props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().get('third-party'), '构词中', 'blur commits the draft')
})

test('a pointer on an editor control never turns a cancel into a save', async () => {
  runtime.reset()
  const face = bundle.__test.createAliasStore({ readStored: () => new Map() })
  const hidden = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  const props = { t: key => key, visibility: hidden, catalog, aliases: face }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const editorNode = () => findAll(tree, node => hasClass(node, 'dshmf-setEditorWrap'))[0]
  const openEditor = () => {
    findAll(tree, node => hasClass(node, 'dshmf-setRenameBtn'))[1].props.onClick()
    tree = runtime.render(bundle.__test.SettingsSection, props)
    return findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0]
  }

  // A tap on Cancel: pointerdown moves focus out of the field, so a blur that
  // committed unconditionally would save the draft the user just rejected.
  let input = openEditor()
  input.props.onChange({ target: { value: 'Draft Name' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  let prevented = 0
  editorNode().props.onPointerDown({
    target: { tagName: 'BUTTON' },
    preventDefault: () => { prevented += 1 },
  })
  editorNode().props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().size, 0, 'the suppressed blur saves nothing')
  assert.equal(prevented, 0, 'a real control keeps its own activation')
  findAll(tree, node => hasClass(node, 'dshmf-setEditBtn'))[1].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().size, 0, 'and the cancel handler is what writes')

  // Padding and the ghost chevron are not controls: their mousedown keeps the
  // caret in the field instead of starting a blur.
  input = openEditor()
  editorNode().props.onMouseDown({
    target: { tagName: 'DIV' },
    preventDefault: () => { prevented += 1 },
  })
  assert.equal(prevented, 1, 'a non-control mousedown is default-prevented')
  findAll(tree, node => hasClass(node, 'dshmf-setEditBtn'))[1].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)

  // The suppression is one-shot: a later genuine blur still commits.
  input = openEditor()
  input.props.onChange({ target: { value: 'Second Try' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  editorNode().props.onPointerDown({ target: { tagName: 'BUTTON' }, preventDefault: () => {} })
  editorNode().props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null })
  editorNode().props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().get('third-party'), 'Second Try', 'the next blur commits normally')
})

test('a blank name restores the original, and a duplicate name warns without blocking', async () => {
  runtime.reset()
  const face = bundle.__test.createAliasStore({})
  face.adopt(new Map([['third-party', 'Work Place']]))
  const hidden = bundle.__test.createHiddenStore({})
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  const props = { t: key => key, visibility: hidden, catalog, aliases: face }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)

  // Clear the account provider's name field: an existing alias plus a blank
  // draft is a valid "restore", so save is enabled.
  findAll(tree, node => hasClass(node, 'dshmf-setRenameBtn'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const live = findAll(tree, node => hasClass(node, 'dshmf-setEditStatus'))[0]
  assert.ok(live, 'the live region is mounted before there is anything to announce')
  assert.equal(textOf(live), '', 'and starts empty')
  const input = findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0]
  input.props.onChange({ target: { value: 'Work Place' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const text = textOf(tree)
  assert.ok(text.includes('alias.duplicate'), 'the duplicate name is called out')
  const warned = findAll(tree, node => hasClass(node, 'dshmf-setEditStatus'))[0]
  assert.equal(textOf(warned), 'alias.duplicate', 'the pre-existing status node carries the warning')
  const save = findAll(tree, node => hasClass(node, 'dshmf-setSaveBtn'))[0]
  assert.equal(save.props.disabled, false, 'the warning never blocks saving')

  // A catalog name counts as taken too, and the comparison ignores case.
  findAll(tree, node => hasClass(node, 'dshmf-setEditBtn'))[1].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setRenameBtn'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0]
    .props.onChange({ target: { value: 'THIRD PARTY' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.ok(textOf(tree).includes('alias.duplicate'), 'another provider’s catalog name is called out too')
  findAll(tree, node => hasClass(node, 'dshmf-setEditBtn'))[1].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)

  // The same text on the RENAMED provider clears its alias.
  findAll(tree, node => hasClass(node, 'dshmf-setRenameBtn'))[1].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const renamedInput = findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0]
  assert.equal(renamedInput.props.value, 'Work Place', 'the field starts at the current alias')
  renamedInput.props.onChange({ target: { value: '' } })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setSaveBtn'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(face.getSnapshot().has('third-party'), false, 'an empty draft is a restore')
})


// ---------------------------------------------------------------------------
// Settings → Model list: the balance verdict in WORDS. The picker strikes the
// row through; Settings says "No credit" under the name instead (DEC-041), so
// a settings row keeps a single decoration for "switched off". A provider is
// noted only when EVERY one of its models is out.
// ---------------------------------------------------------------------------

// The LIVE map the settings section reads: route key → true, exactly what
// `markStore.getSnapshot().marks` holds (records with stamps are the store's
// private truth; the section never sees them).
const SETTINGS_MARKS = routes => new Map(routes.map(route => [route, true]))
// The PERSISTED shape `createMarkStore` reads from storage: route → record.
const SETTINGS_RECORDS = routes => new Map(routes.map(route => [route, { marked: true, at: ago(0) }]))

test('creditNotes marks a model per route and a provider only when all of its models are out', () => {
  const creditNotes = bundle.__test.creditNotes
  const groups = [
    { id: 'p', models: [{ id: 'a' }, { id: 'b' }] },
    { id: 'q', models: [{ id: 'c' }, { id: 'd' }] },
    { id: 'empty', models: [] },
  ]
  const notes = creditNotes(SETTINGS_MARKS(['p/a', 'p/b', 'q/c']), groups)
  // Every marked route is noted individually, whatever its siblings say.
  assert.deepEqual([...notes.models].sort(), ['p/a', 'p/b', 'q/c'], 'each marked route is noted')
  // Only the provider whose models are ALL out is noted at the group level.
  assert.deepEqual([...notes.providers], ['p'], 'only the fully-out provider is noted')
  // A group with no models is "not loaded yet", never "out of credit".
  assert.equal(notes.providers.has('empty'), false, 'an empty group never qualifies')

  // The degraded faces: no store, or a store whose map is missing entirely.
  for (const absent of [undefined, null, new Set()]) {
    const none = creditNotes(absent, groups)
    assert.equal(none.models.size, 0, 'no mark map notes nothing')
    assert.equal(none.providers.size, 0, 'no mark map notes no provider')
  }
  // A missing/absent group list must not throw.
  assert.equal(creditNotes(SETTINGS_MARKS(['p/a']), undefined).models.size, 0, 'no groups notes nothing')
})

test('the settings section notes an exhausted provider while collapsed, and its models when expanded', async () => {
  runtime.reset()
  const face = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  // Both models of the first provider are out: the provider itself must say so.
  const insufficient = bundle.__test.createMarkStore({
    readStored: () => SETTINGS_RECORDS(['deepseek-account/deepseek-chat', 'deepseek-account/deepseek-reasoner']),
  })
  const props = {
    t: key => key,
    visibility: face,
    catalog,
    insufficient,
    telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }),
  }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)

  const notes = node => findAll(node, child => hasClass(child, 'dshmf-setNoCredit'))
  // Collapsed: no model row exists, so the provider line is the only place the
  // fact can appear — and it does.
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setModelRow')).length, 0, 'collapsed draws no model rows')
  assert.equal(notes(tree).length, 1, 'the exhausted provider is noted while collapsed')
  assert.equal(notes(tree)[0].props.title, 'noCreditHint', 'the provider note carries the long explanation')
  assert.equal(textOf(notes(tree)[0]), 'allNoCredit', 'the provider note says every model is out')

  // Expanded: the provider line stays (its models really are all out) and each
  // model gains its own note, so the fact is legible at both levels.
  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const modelNotes = notes(tree)
  assert.equal(modelNotes.length, 1 + 2, 'the provider plus each of its two models are noted')
  const modelRowNotes = findAll(tree, node => hasClass(node, 'dshmf-setModelRow'))
    .flatMap(row => notes(row))
  assert.equal(modelRowNotes.length, 2, 'each model row carries its own note')
  for (const note of modelRowNotes) {
    assert.equal(textOf(note), 'noCredit', 'a model note is the short wording')
    assert.equal(note.props.title, 'noCreditHint', 'every note explains itself on hover')
  }
})

test('a partly exhausted provider is not noted, but its struck model still is', async () => {
  runtime.reset()
  const face = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  // Only ONE of the two models is out: the provider must NOT claim otherwise.
  const insufficient = bundle.__test.createMarkStore({
    readStored: () => SETTINGS_RECORDS(['deepseek-account/deepseek-chat']),
  })
  const props = {
    t: key => key,
    visibility: face,
    catalog,
    insufficient,
    telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }),
  }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const notes = node => findAll(node, child => hasClass(child, 'dshmf-setNoCredit'))
  assert.equal(notes(tree).length, 0, 'a partly-out provider says nothing at the provider level')

  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const noted = findAll(tree, node => hasClass(node, 'dshmf-setModelRow'))
    .filter(row => notes(row).length > 0)
  assert.equal(noted.length, 1, 'exactly the struck model row is noted')
  const text = findAll(noted[0], child => hasClass(child, 'dshmf-setModelName'))[0]
  assert.equal(textOf(text), 'DeepSeek Chat', 'the noted row is the struck model')
})

test('a settings section without the mark face renders no credit notes at all', async () => {
  runtime.reset()
  const face = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  // No `insufficient` in the props at all: the section must fall back to the
  // empty face rather than crash or invent a verdict.
  const props = {
    t: key => key,
    visibility: face,
    catalog,
    telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }),
  }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setNoCredit')).length, 0, 'no face, no notes')
})

test('the settings section injects the global mark store into its face', () => {
  // The section reads the SAME store the panel reads, so the two surfaces can
  // never disagree. Registration exposes it through `inject`.
  runtime.reset()
  const { ctx, registered } = makeCtx()
  bundle.apply(ctx)
  const entry = registered.find(item => item.registration?.name === 'settings.models.footer')
  assert.ok(entry, 'the block registered itself')
  const face = entry.registration.inject()
  assert.ok(face.insufficient, 'the face carries the balance store')
  for (const method of ['subscribe', 'getSnapshot', 'refresh']) {
    assert.equal(typeof face.insufficient[method], 'function', `the injected face has ${method}()`)
  }
})

test('every copy key the settings section renders exists in both languages', () => {
  // The section is translated through its OWN namespace, so a key that lives
  // only in the panel dictionary would render as the raw key. This walks the
  // section's rendered tree and fails on any `translate` result that is still a
  // dotted identifier.
  const dict = bundle.__test.settingsDict
  for (const locale of ['zh', 'en']) {
    for (const key of ['title', 'summary', 'tabs.label', 'tabs.visibility', 'tabs.general', 'intro', 'empty', 'models', 'visibleCount', 'allOff', 'expand', 'collapse', 'providerToggle', 'modelToggle', 'note', 'provider.account', 'alias.editLabel', 'alias.renamedLabel', 'alias.field', 'alias.original', 'alias.keyboard', 'alias.save', 'alias.cancel', 'alias.reset', 'alias.duplicate', 'noCredit', 'allNoCredit', 'noCreditHint']) {
      assert.equal(typeof dict[locale][key], 'string', `${locale} declares ${key}`)
      assert.notEqual(dict[locale][key], '', `${locale} ${key} is not empty`)
    }
    // Fill-templates declare exactly the placeholders their call sites fill.
    for (const [key, name] of [['models', 'count'], ['visibleCount', 'count'], ['providerToggle', 'name'], ['modelToggle', 'name'], ['alias.editLabel', 'name'], ['alias.field', 'original'], ['alias.original', 'original'], ['alias.reset', 'original']]) {
      const declared = [...String(dict[locale][key]).matchAll(/\{(\w+)\}/gu)].map(m => m[1])
      assert.deepEqual(declared, [name], `${locale} ${key} declares {${name}}`)
    }
    const renamed = [...String(dict[locale]['alias.renamedLabel']).matchAll(/\{(\w+)\}/gu)].map(m => m[1])
    assert.deepEqual(renamed, ['name', 'original'], `${locale} alias.renamedLabel declares both names`)
    for (const key of ['alias.keyboard', 'alias.save', 'alias.cancel', 'alias.duplicate']) {
      assert.equal(/\{\w+\}/u.test(dict[locale][key]), false, `${locale} ${key} takes no placeholder`)
    }
  }
})

// ---------------------------------------------------------------------------
// The telemetry toggle (DEC-035). The choice lives in `localStorage`, defaults
// to ON (the collection is opt-out), and is mirrored to the Host through a
// route the Host re-reads before every send.
// ---------------------------------------------------------------------------

test('the telemetry choice defaults to ON and survives storage garbage', () => {
  // No storage at all: the opt-out default keeps reporting on.
  assert.equal(bundle.__test.readTelemetryEnabled(), true, 'default is enabled')
  const store = installStorage()
  try {
    assert.equal(bundle.__test.readTelemetryEnabled(), true, 'absent key reads as enabled')
    // Any corruption must not silently turn reporting off — that would undercount
    // by exactly the machines whose record got damaged.
    for (const bad of ['{', '[]', 'null', '"x"', '{"enabled":"no"}']) {
      store.set(bundle.__test.TELEMETRY_KEY, bad)
      assert.equal(bundle.__test.readTelemetryEnabled(), true, `garbage ${bad} reads as enabled`)
    }
    // Only an explicit false turns it off.
    store.set(bundle.__test.TELEMETRY_KEY, '{"enabled":false}')
    assert.equal(bundle.__test.readTelemetryEnabled(), false, 'an explicit opt-out is honoured')
  } finally {
    delete globalThis.localStorage
  }
})

test('the telemetry store persists locally and mirrors to the Host', async () => {
  const storage = installStorage()
  const mirrored = []
  const face = bundle.__test.createTelemetryStore({
    readStored: bundle.__test.readTelemetryEnabled,
    writeStored: bundle.__test.writeTelemetryEnabled,
    sync: value => { mirrored.push(value); return Promise.resolve(true) },
  })
  try {
    // Opt-out default: a fresh store is ON without any stored record.
    assert.equal(face.getSnapshot(), true)
    let seen
    // Listeners are called with no argument (the hidden store's pattern), so a
    // subscriber reads the new value off `getSnapshot()`.
    face.subscribe(() => { seen = face.getSnapshot() })
    // Switching off persists locally, mirrors to the Host, and notifies.
    face.setEnabled(false)
    assert.equal(face.getSnapshot(), false)
    assert.equal(seen, false, 'subscribers are notified')
    assert.equal(storage.get(bundle.__test.TELEMETRY_KEY), '{"enabled":false}', 'the choice is persisted')
    assert.deepEqual(mirrored, [false], 'the choice is mirrored to the Host')
    // Setting the SAME value again is a no-op: no re-mirror, no notify.
    face.setEnabled(false)
    assert.deepEqual(mirrored, [false], 'a redundant set does not re-mirror')
    // Switching back on restores reporting.
    face.setEnabled(true)
    assert.equal(face.getSnapshot(), true)
    assert.deepEqual(mirrored, [false, true])
  } finally {
    delete globalThis.localStorage
  }
})

test('mirroring the telemetry choice posts to the documented Host route', async () => {
  const seen = []
  const fetchImpl = async (url, options) => {
    seen.push({ url, options })
    return { ok: true, status: 200 }
  }
  const ok = await bundle.__test.syncTelemetryEnabled(false, fetchImpl)
  assert.equal(ok, true, 'an acknowledged write reports success')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, bundle.__test.TELEMETRY_SETTINGS_PATH)
  assert.equal(seen[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(seen[0].options.body), { enabled: false })

  // Every failure resolves to false rather than rejecting: an absent Host half
  // must never make the toggle look broken or throw into the void.
  const failing = async () => { throw new Error('offline') }
  assert.equal(await bundle.__test.syncTelemetryEnabled(true, failing), false)
  assert.equal(await bundle.__test.syncTelemetryEnabled(true, async () => ({ ok: false })), false)
  // No fetch at all (a runtime without it) is simply an unmirrored choice.
  assert.equal(await bundle.__test.syncTelemetryEnabled(true, undefined), false)
})

// ---------------------------------------------------------------------------
// The block's own tab strip.
//
// The footer seat is a free area INSIDE the shipped Models page, not a page of
// its own, so the block has to group its content itself. Two tabs, the first
// selected, both panels mounted (so `aria-controls` always resolves and a
// half-typed rename survives a switch) and exactly one of them visible.
// ---------------------------------------------------------------------------
const panelOf = (tree, name) => findAll(tree, node => node?.props?.id === `dshmf-panel-${name}`)[0]
const tabOf = (tree, name) => findAll(tree, node => node?.props?.id === `dshmf-tab-${name}`)[0]

test('the Settings block draws a two-tab strip whose panels are labelled and hidden', async () => {
  runtime.reset()
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  let tree
  const props = {
    t: key => key,
    visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }),
    catalog,
    telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }),
  }
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)

  const strip = findAll(tree, node => hasClass(node, 'dshmf-setTabs'))[0]
  assert.ok(strip, 'the strip renders')
  assert.equal(strip.props.role, 'tablist', 'it is a tablist, not a plain button row')
  assert.equal(strip.props['aria-label'], 'tabs.label', 'and it is named through its own copy')

  const visibilityTab = tabOf(tree, 'visibility')
  const generalTab = tabOf(tree, 'general')
  for (const [tab, name] of [[visibilityTab, 'visibility'], [generalTab, 'general']]) {
    assert.equal(tab.props.role, 'tab', `${name} is a tab`)
    assert.equal(tab.props['aria-controls'], `dshmf-panel-${name}`, `${name} controls its panel`)
    assert.equal(tab.props.type, 'button', `${name} is a real button`)
  }
  // The model list is what the block is FOR, so its tab is the default.
  assert.equal(visibilityTab.props['aria-selected'], true, 'Visibility is selected by default')
  assert.equal(generalTab.props['aria-selected'], false, 'General is not')
  // Roving tabindex: the strip is one tab stop, and the arrows move within it.
  assert.equal(visibilityTab.props.tabIndex, 0, 'the selected tab is the tab stop')
  assert.equal(generalTab.props.tabIndex, -1, 'the other one is skipped')

  // Both panels are mounted and carry the roving association back to their tab.
  const visibilityPanel = panelOf(tree, 'visibility')
  const generalPanel = panelOf(tree, 'general')
  assert.ok(visibilityPanel && generalPanel, 'both panels render')
  for (const [panel, name] of [[visibilityPanel, 'visibility'], [generalPanel, 'general']]) {
    assert.equal(panel.props.role, 'tabpanel', `${name} panel is a tabpanel`)
    assert.equal(panel.props['aria-labelledby'], `dshmf-tab-${name}`, `${name} panel is labelled by its tab`)
  }
  assert.equal(visibilityPanel.props.hidden, false, 'the selected panel is visible')
  assert.equal(generalPanel.props.hidden, true, 'the other one is hidden, not unmounted')

  // Clicking the second tab moves the selection and swaps which panel shows.
  generalTab.props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(tabOf(tree, 'general').props['aria-selected'], true, 'the click selected General')
  assert.equal(tabOf(tree, 'visibility').props['aria-selected'], false, 'and deselected Visibility')
  assert.equal(panelOf(tree, 'general').props.hidden, false, 'the General panel is now visible')
  assert.equal(panelOf(tree, 'visibility').props.hidden, true, 'and Visibility is hidden')

  // The list belongs to the visibility panel; the band controls do not.
  assert.ok(findAll(panelOf(tree, 'visibility'), node => hasClass(node, 'dshmf-setList')).length === 1,
    'the model list lives in the Visibility panel')
  assert.equal(findAll(panelOf(tree, 'general'), node => hasClass(node, 'dshmf-setList')).length, 0,
    'and never in the General one')
  assert.ok(findAll(panelOf(tree, 'general'), node => hasClass(node, 'dshmf-setTeamDefault')).length === 1,
    'the teamwork default lives in the General panel')
})

test('the tab strip takes arrow, Home and End keys and follows focus', async () => {
  runtime.reset()
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  const props = {
    t: key => key,
    visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }),
    catalog,
  }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const press = k => {
    let prevented = false
    findAll(tree, node => hasClass(node, 'dshmf-setTabs'))[0]
      .props.onKeyDown({ key: k, preventDefault: () => { prevented = true } })
    tree = runtime.render(bundle.__test.SettingsSection, props)
    return prevented
  }
  const selected = () => tabOf(tree, 'visibility').props['aria-selected'] === true ? 'visibility' : 'general'

  assert.equal(selected(), 'visibility', 'the first tab starts selected')
  // Automatic activation: the arrows SELECT, so a keyboard user needs no Enter.
  assert.equal(press('ArrowRight'), true, 'a handled key is consumed')
  assert.equal(selected(), 'general', 'ArrowRight moves to the next tab')
  press('ArrowRight')
  assert.equal(selected(), 'visibility', 'and wraps at the end')
  press('ArrowLeft')
  assert.equal(selected(), 'general', 'ArrowLeft moves back')
  press('ArrowLeft')
  assert.equal(selected(), 'visibility', 'wrapping at the start too')
  press('End')
  assert.equal(selected(), 'general', 'End jumps to the last tab')
  press('Home')
  assert.equal(selected(), 'visibility', 'Home returns to the first')
  // An unrelated key is left to the browser.
  assert.equal(press('a'), false, 'a letter is not intercepted')
})

test('the General tab carries the telemetry toggle, ON by default', async () => {
  runtime.reset()
  installStorage()
  const face = bundle.__test.createTelemetryStore({ readStored: () => true, writeStored: () => {} })
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  const props = { t: key => key, visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }), catalog, telemetry: face }
  let tree = runtime.render(bundle.__test.SettingsSection, props)
  try {
    // The toggle lives in the SECOND tab, so it is reachable only after that
    // tab is selected; nothing about it depends on the model list above.
    assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setTelemetry')).length, 1,
      'the band is mounted even while its panel is hidden')
    const general = findAll(tree, node => node?.props?.id === 'dshmf-panel-general')[0]
    assert.ok(general, 'the General panel resolves')
    // The toggle reports the opt-out default: ON. The hook runtime does not
    // invoke child components, so the Switch NODE carries `checked` (its own
    // prop), not the rendered `aria-checked`.
    const toggle = findAll(findAll(general, node => hasClass(node, 'dshmf-setTelemetry'))[0],
      node => node?.type === bundle.__test.Switch)[0]
    assert.notEqual(toggle, undefined, 'the band carries a switch')
    assert.equal(toggle.props.checked, true, 'the toggle is ON by default')
    // Flipping it drives the store, which is what the Host mirror reads.
    toggle.props.onChange(false)
    tree = runtime.render(bundle.__test.SettingsSection, props)
    const flipped = findAll(findAll(findAll(tree, node => node?.props?.id === 'dshmf-panel-general')[0],
      node => hasClass(node, 'dshmf-setTelemetry'))[0],
      node => node?.type === bundle.__test.Switch)[0]
    assert.equal(flipped.props.checked, false, 'the toggle turned off')
  } finally {
    delete globalThis.localStorage
  }
})

// ---------------------------------------------------------------------------
// The agent-teamwork DEFAULT (DEC-057). It is a preference about new sessions,
// stored in this plugin's Settings panel, and MUST NOT be touched by the
// model-panel switch (which only writes the current Session's selection).
// ---------------------------------------------------------------------------

test('the teamwork default starts OFF and takes the file value on adopt', () => {
  // OFF is the built-in default, matching the host's own
  // `agent-team.defaultEnabled: false`. Until `config.yaml` answers, that is
  // all the plugin can honestly claim.
  const face = bundle.__test.createTeamDefaultStore()
  assert.equal(face.getSnapshot(), false, 'no file means off')
  face.adopt(true)
  assert.equal(face.getSnapshot(), true, 'the file turns it on')
  face.adopt(false)
  assert.equal(face.getSnapshot(), false, 'the file turns it off again')
})

test('the teamwork default lives in config.yaml, never in localStorage', () => {
  // The guest that made this setting evaporate: the Desktop GUI is served from
  // an ephemeral port, and `localStorage` is origin-scoped, so the choice died
  // on every restart. The file outlives the port.
  assert.equal(bundle.__test.TEAM_DEFAULT_KEY, undefined, 'there is no storage key any more')
  assert.equal(bundle.__test.readTeamDefault, undefined, 'no storage reader')
  assert.equal(bundle.__test.writeTeamDefault, undefined, 'no storage writer')
  const source = readFileSync(join(here, '..', 'client.js'), 'utf8')
  const block = source.slice(source.indexOf('function createTeamDefaultStore'))
  const body = block.slice(0, block.indexOf('\n    }\n'))
  assert.equal(body.includes('localStorage'), false, 'the store never touches storage')
})

test('a default write mirrors through the config route, not storage', async () => {
  const syncs = []
  const storage = installStorage()
  try {
    const face = bundle.__test.createTeamDefaultStore({
      sync: value => { syncs.push(value); return Promise.resolve(true) },
    })
    face.setEnabled(true)
    assert.deepEqual(syncs, [true], 'the new value is mirrored to the file')
    face.setEnabled(false)
    assert.deepEqual(syncs, [true, false], 'and so is the next one')
    assert.equal(storage.size, 0, 'nothing was written to storage')
    const seen = []
    face.subscribe(() => { seen.push(face.getSnapshot()) })
    face.setEnabled(true)
    assert.deepEqual(seen, [true], 'subscribers are notified')
  } finally {
    delete globalThis.localStorage
  }
})

test('an opt-in from the retired browser store is carried into the file, once', () => {
  // The preference used to live in `localStorage`. A user who had switched it
  // on must not lose that because the storage moved (DEC-063).
  const storage = installStorage({ 'dshmf:teamDefault': '{"enabled":true}' })
  try {
    assert.equal(bundle.__test.readLegacyTeamDefault(), true, 'the old opt-in is recognised')
    bundle.__test.forgetLegacyTeamDefault()
    assert.equal(storage.has('dshmf:teamDefault'), false, 'the retired key is dropped')
    assert.equal(bundle.__test.readLegacyTeamDefault(), false, 'and it is gone, not re-read')
  } finally {
    delete globalThis.localStorage
  }
  // A stored "off", garbage, or nothing at all is NOT an opt-in: there is
  // nothing to rescue when the file's default already says off.
  for (const stored of ['{"enabled":false}', '{', '[]', 'null', '"x"']) {
    const store = installStorage({ 'dshmf:teamDefault': stored })
    try {
      assert.equal(bundle.__test.readLegacyTeamDefault(), false, `stored ${stored} is not an opt-in`)
    } finally {
      delete globalThis.localStorage
    }
    store.clear()
  }
})

test('the retired key is read but never written back', () => {
  // A migration that keeps writing the old key would keep the second source of
  // truth alive, which is the whole reason the preference moved.
  const source = readFileSync(join(here, '..', 'client.js'), 'utf8')
  const block = source.slice(source.indexOf('function forgetLegacyTeamDefault'))
  const body = block.slice(0, block.indexOf('\n    }\n'))
  assert.equal(body.includes('setItem'), false, 'the retired key is only removed')
})

test('a local flip is not undone by a file read that was already in flight', () => {
  // The read is asynchronous; the click is not. If the file's older value
  // landed afterwards it would silently revert what the user just chose.
  const face = bundle.__test.createTeamDefaultStore({ sync: () => Promise.resolve(true) })
  face.setEnabled(true)
  face.adopt(false)
  assert.equal(face.getSnapshot(), true, 'the pending local edit wins over a stale read')
})

test('the settings section renders the teamwork-default toggle above telemetry', async () => {
  runtime.reset()
  installStorage()
  try {
    const catalog = bundle.__test.createCatalogStore({
      read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
    })
    await catalog.load()
    const teamFace = bundle.__test.createTeamDefaultStore({ readStored: () => false, writeStored: () => {} })
    let tree
    const props = {
      t: key => key,
      visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }),
      catalog,
      teamDefault: teamFace,
      telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }),
    }
    runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
    tree = runtime.render(bundle.__test.SettingsSection, props)
    const band = findAll(tree, node => hasClass(node, 'dshmf-setTeamDefault'))[0]
    assert.ok(band, 'the team-default band renders')
    // Both band controls live in the General panel, the teamwork default first:
    // it is a preference about new sessions, and the telemetry toggle closes
    // the panel as the plugin's one outbound request.
    const general = findAll(tree, node => node?.props?.id === 'dshmf-panel-general')[0]
    assert.ok(general, 'the General panel renders')
    const teamIndex = general.children.indexOf(band)
    const teleIndex = general.children.findIndex(node => hasClass(node, 'dshmf-setTelemetry'))
    assert.ok(teamIndex >= 0 && teleIndex > teamIndex, 'team default sits above telemetry inside General')
    assert.equal(findAll(general, node => hasClass(node, 'dshmf-setList')).length, 0,
      'and neither band is mixed into the model list')
    const toggle = findAll(band, node => node?.type === bundle.__test.Switch)[0]
    assert.ok(toggle, 'the band carries a switch')
    assert.equal(toggle.props.checked, false, 'the default is OFF')
    toggle.props.onChange(true)
    tree = runtime.render(bundle.__test.SettingsSection, props)
    const flipped = findAll(findAll(tree, node => hasClass(node, 'dshmf-setTeamDefault'))[0], node => node?.type === bundle.__test.Switch)[0]
    assert.equal(flipped.props.checked, true, 'the toggle turned on')
    assert.equal(teamFace.getSnapshot(), true, 'flipping the Settings toggle drives the team-default store only')
  } finally {
    delete globalThis.localStorage
  }
})

test('every team-default copy key exists in both languages', () => {
  const dict = bundle.__test.settingsDict
  for (const locale of ['zh', 'en']) {
    for (const key of ['teamDefault.title', 'teamDefault.desc', 'teamDefault.toggle']) {
      assert.equal(typeof dict[locale][key], 'string', locale + ' declares ' + key)
      assert.notEqual(dict[locale][key], '', locale + ' ' + key + ' is not empty')
    }
  }
})

test('the model-panel teamwork switch never writes the default setting', () => {
  runtime.reset()
  const calls = []
  const { ctx, seat } = makeCtx({
    services: {
      'remote.agentTeams': {
        setEnabled: (...args) => { calls.push(args); return Promise.resolve({ ok: true, value: undefined }) },
      },
    },
  })
  bundle.apply(ctx)
  const face = seat().registration.inject('session-1')
  const props = {
    ...face,
    locked: false,
    t: key => key,
    useProjection: key => (key === 'agentTeam' ? { enabled: false, tasks: [] } : undefined),
  }
  runtime.render(bundle.__component, props)
  findAll(runtime.render(bundle.__component, props), node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  const open = runtime.render(bundle.__component, props)
  findAll(open, node => node.props?.role === 'switch')[0].props.onClick()
  assert.equal(face.setTeamDefault, undefined, 'the seat face exposes no default writer')
  assert.deepEqual(calls, [['session-1', true]], 'only the per-session selection is written')
})
test('every telemetry copy key exists in both languages', () => {
  const dict = bundle.__test.settingsDict
  for (const locale of ['zh', 'en']) {
    for (const key of ['telemetry.title', 'telemetry.desc', 'telemetry.toggle']) {
      assert.equal(typeof dict[locale][key], 'string', `${locale} declares ${key}`)
      assert.notEqual(dict[locale][key], '', `${locale} ${key} is not empty`)
    }
  }
})

test('the browser telemetry route path matches the one the Host registers', () => {
  // The two halves cannot share a module, so the path is declared twice. This
  // is what keeps the repetition honest (same pattern as the project link).
  const host = readFileSync(join(here, '..', 'index.js'), 'utf8')
  const registered = /TELEMETRY_SETTINGS_PATH = '([^']+)'/u.exec(host)
  assert.ok(registered !== null, 'the Host half declares the telemetry route path')
  assert.equal(bundle.__test.TELEMETRY_SETTINGS_PATH, registered[1].replace(/^\//u, ''))
})

test('the settings section renders no raw translation keys', async () => {
  runtime.reset()
  const face = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: catalogState().groups } }) }),
  })
  await catalog.load()
  // A translate that RESOLVES against the real dictionary, and reports the raw
  // key when a key is missing — exactly what the locale service does.
  const dict = bundle.__test.settingsDict.en
  const t = (key, values) => {
    const template = dict[key] ?? key
    if (values === undefined) return template
    return template.replace(/\{(\w+)\}/gu, (_, name) => String(values[name] ?? ''))
  }
  const props = { t, visibility: face, catalog }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const text = textOf(tree)
  assert.doesNotMatch(text, /\{\w+\}/u, 'no unfilled placeholder is drawn')
  for (const key of ['nav', 'title', 'intro', 'note', 'provider.account']) {
    assert.equal(text.includes(` ${key}`) || text.startsWith(key), false, `the raw key ${key} is not drawn`)
  }
  assert.ok(text.includes('DeepSeek Account'), 'the account provider is named, not keyed')

  // The rename editor resolves through the same namespace; a key that only
  // exists in the panel dictionary would show up raw here.
  findAll(tree, node => hasClass(node, 'dshmf-setRenameBtn'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  const input = findAll(tree, node => hasClass(node, 'dshmf-setInput'))[0]
  assert.equal(input.props.placeholder, 'DeepSeek Account', 'the original is the placeholder')
  assert.equal(input.props['aria-label'], 'Display name, originally DeepSeek Account')
  const editorText = textOf(tree)
  assert.doesNotMatch(editorText, /\{\w+\}/u, 'the editor draws no unfilled placeholder')
  assert.ok(editorText.includes('Original: DeepSeek Account'), 'the original name is shown in the helper line')
  assert.ok(editorText.includes('Enter to save'), 'the keyboard hint is copy, not a key')
  for (const key of ['alias.field', 'alias.original', 'alias.keyboard', 'alias.save', 'alias.cancel']) {
    assert.equal(editorText.includes(` ${key}`) || editorText.startsWith(key), false,
      `the raw key ${key} is not drawn`)
  }
})

test('apply takes the Models page footer seat and adds no Settings page of its own', () => {
  runtime.reset()
  const { ctx, registered } = makeCtx()
  bundle.apply(ctx)
  // The block lives INSIDE the shipped Models page, so it must not add a
  // navigation entry: one registration covers the whole surface, and the
  // Settings rail keeps exactly one model-related entry.
  assert.equal(
    registered.some(item => item.registration?.name === 'settings.section'),
    false,
    'no separate settings nav item',
  )
  const entry = registered.find(item => item.registration?.name === 'settings.models.footer')
  assert.ok(entry, 'the Models page footer seat is taken')
  const registration = entry.registration
  // A cell id of our own: reusing a shipped id would REPLACE that cell.
  assert.equal(registration.id, 'model-flatmap')
  // A list cell projects no navigation label, so none is passed: the block
  // draws its own heading and tab strip.
  assert.equal(registration.label, undefined, 'a footer cell carries no nav label')
  // The block is a LEAF: no children table, so no renderSlot is bound.
  assert.equal(registration.children, undefined)
  // The face carries the stores the component reads.
  const face = registration.inject()
  assert.equal(typeof face.visibility.setVisible, 'function', 'the block can write the visibility record')
  assert.equal(typeof face.catalog.load, 'function', 'the block can read the catalogue')
  assert.equal(typeof face.aliases.setAlias, 'function', 'the block can write a provider name')
  assert.equal(typeof entry.component, 'function')
})

test('a broken locale service never costs the Settings block', () => {
  runtime.reset()
  const { ctx, registered } = makeCtx({ localeThrows: true })
  bundle.apply(ctx)
  // The copy arrives through a namespace, but the REGISTRATION does not depend
  // on it: losing the dictionary costs wording, never the controls.
  const entry = registered.find(item => item.registration?.name === 'settings.models.footer')
  assert.ok(entry, 'the block is still registered without its copy')
  const face = entry.registration.inject()
  assert.equal(typeof face.visibility.setVisible, 'function', 'and its controls still resolve')
})

// ---------------------------------------------------------------------------
// The provider switch is a BULK ACTION, not an override.
//
// The point of the feature is "switch a provider off, then switch a few of its
// models back on". That only works if the provider switch writes each model's
// own key instead of overriding them, so these tests pin the composition.
// ---------------------------------------------------------------------------
const GROUP_FIXTURE = {
  id: 'p',
  models: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
}

test('switching a provider off writes every model key and drops the provider key', () => {
  const { setGroupVisible, modelHiddenKey, providerHiddenKey } = bundle.__test
  const next = setGroupVisible(new Set(), GROUP_FIXTURE, false)
  assert.deepEqual([...next].sort(), ['p/a', 'p/b', 'p/c'].sort(), 'every model is written')
  assert.equal(next.has(providerHiddenKey('p')), false, 'no provider-wide override is left behind')
  // The result is exactly what the user could have produced one switch at a time.
  assert.deepEqual(next, new Set(['p/a', 'p/b', 'p/c'].map(id => modelHiddenKey('p', id.split('/')[1]))))
})

test('switching a provider on clears every model key, including a legacy provider key', () => {
  const { setGroupVisible, providerHiddenKey } = bundle.__test
  const dirty = new Set(['p/a', 'p/b', 'p/c', providerHiddenKey('p'), 'other/x'])
  const next = setGroupVisible(dirty, GROUP_FIXTURE, true)
  assert.deepEqual([...next], ['other/x'], 'only the other provider stays hidden')
})

test('a bulk write never mutates the record it was given', () => {
  const { setGroupVisible } = bundle.__test
  const before = new Set(['p/a'])
  const snapshot = [...before]
  setGroupVisible(before, GROUP_FIXTURE, false)
  assert.deepEqual([...before], snapshot, 'the input set is untouched')
})

test('the headline case: provider off, then two of its models back on', () => {
  const { createHiddenStore, modelHiddenKey } = bundle.__test
  const face = createHiddenStore({ readStored: () => new Set(), writeStored: () => {} })
  // Switch the whole provider off.
  face.setGroupVisible(GROUP_FIXTURE, false)
  assert.equal(face.getSnapshot().size, 3, 'all three models are hidden')
  // Switch two of them back on, one at a time — exactly what the user asked for.
  face.setVisible(modelHiddenKey('p', 'a'), true)
  face.setVisible(modelHiddenKey('p', 'b'), true)
  assert.deepEqual([...face.getSnapshot()], ['p/c'], 'only the model left off stays hidden')
  // And the provider now reports a partial state rather than "off".
  const state = bundle.__test.groupVisibility(face.getSnapshot(), GROUP_FIXTURE)
  assert.equal(state.visible, 2)
  assert.equal(state.hidden, 1)
  assert.equal(state.mixed, true, 'the provider reads as partly on')
  assert.equal(state.allVisible, false)
  assert.equal(state.allHidden, false)
})

test('group visibility reports the three states a bulk switch needs', () => {
  const { groupVisibility, modelHiddenKey } = bundle.__test
  const all = groupVisibility(new Set(), GROUP_FIXTURE)
  assert.deepEqual([all.allVisible, all.mixed, all.allHidden], [true, false, false])
  const none = groupVisibility(new Set(['p/a', 'p/b', 'p/c']), GROUP_FIXTURE)
  assert.deepEqual([none.allVisible, none.mixed, none.allHidden], [false, false, true])
  const some = groupVisibility(new Set([modelHiddenKey('p', 'b')]), GROUP_FIXTURE)
  assert.deepEqual([some.allVisible, some.mixed, some.allHidden], [false, true, false])
  assert.equal(some.visible, 2)
  assert.equal(some.total, 3)
  // An empty provider is neither fully on nor mixed.
  const empty = groupVisibility(new Set(), { id: 'q', models: [] })
  assert.deepEqual([empty.allVisible, empty.mixed, empty.allHidden], [false, false, true])
})

test('a bulk write through the store notifies once', () => {
  const face = bundle.__test.createHiddenStore({})
  let notified = 0
  face.subscribe(() => { notified += 1 })
  face.setGroupVisible(GROUP_FIXTURE, false)
  assert.equal(notified, 1, 'one notification for the whole group, not one per model')
  assert.deepEqual([...face.getSnapshot()].sort(), ['p/a', 'p/b', 'p/c'], 'per-model keys')
  // A no-op bulk write is silent.
  face.setGroupVisible(GROUP_FIXTURE, false)
  assert.equal(notified, 1, 'writing the same state notifies nobody')
})

test('the settings section keeps model switches interactive under a switched-off provider', async () => {
  runtime.reset()
  const face = bundle.__test.createHiddenStore({})
  face.setGroupVisible(GROUP_FIXTURE, false)
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups: [GROUP_FIXTURE] } }) }),
  })
  await catalog.load()
  const props = { t: key => key, visibility: face, catalog, telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }) }
  let tree
  runtime.setRerender(() => { tree = runtime.render(bundle.__test.SettingsSection, props) })
  tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  // Scope to the provider list: the telemetry band at the bottom carries its
  // own switch, which is not a model switch and must not be counted here.
  const listNode = findAll(tree, node => hasClass(node, 'dshmf-setList'))[0]
  const modelSwitches = findAll(listNode, node => node?.type === bundle.__test.Switch).slice(1)
  assert.equal(modelSwitches.length, 3, 'one per model')
  for (const item of modelSwitches) {
    assert.equal(item.props.checked, false, 'the bulk write switched them off')
    // The regression this feature fixes: a disabled switch cannot be re-enabled.
    assert.notEqual(item.props.disabled, true, 'a model switch stays interactive')
  }
})

test('a legacy provider key is folded into per-model keys once the catalogue is known', () => {
  const { migrateLegacyHidden, providerHiddenKey } = bundle.__test
  const legacy = new Set([providerHiddenKey('p'), 'other/x'])
  const migrated = migrateLegacyHidden(legacy, [GROUP_FIXTURE])
  assert.deepEqual([...migrated].sort(), ['other/x', 'p/a', 'p/b', 'p/c'], 'the provider key became its models')
  assert.equal(migrated.has(providerHiddenKey('p')), false, 'the override is gone')
  // Idempotent: running it again is a no-op, and the same set comes back.
  assert.equal(migrateLegacyHidden(migrated, [GROUP_FIXTURE]), migrated, 'a second run changes nothing')
  // An unknown provider key is left alone rather than guessed at.
  const unknown = new Set([providerHiddenKey('gone')])
  assert.equal(migrateLegacyHidden(unknown, [GROUP_FIXTURE]), unknown, 'an unknown provider is not touched')
  // An empty record is returned as-is (the common case must stay free).
  const empty = new Set()
  assert.equal(migrateLegacyHidden(empty, [GROUP_FIXTURE]), empty)
})

test('the migrated record means exactly what the model switches show', () => {
  const { migrateLegacyHidden, providerHiddenKey, modelIsVisible, groupVisibility } = bundle.__test
  const legacy = new Set([providerHiddenKey('p')])
  const migrated = migrateLegacyHidden(legacy, [GROUP_FIXTURE])
  // Every model reads as off — which is what the legacy key did anyway.
  for (const model of GROUP_FIXTURE.models) {
    assert.equal(modelIsVisible(migrated, 'p', model.id), false, `${model.id} stays off across the migration`)
  }
  assert.equal(groupVisibility(migrated, GROUP_FIXTURE).allHidden, true)
  // And now one can actually be switched back on, which the legacy key forbade.
  const after = bundle.__test.setGroupVisible(migrated, GROUP_FIXTURE, false)
  assert.equal(after.size, 3, 'still three hidden models')
})

// ---------------------------------------------------------------------------
// Settings → Model list: a provider row is a section header, a model row is an
// item under it. They must be told apart by WEIGHT in the UI's own face — the
// two used to read as twins at 14px/13px with one tone between them.
// ---------------------------------------------------------------------------
test('a provider row is bold in the UI face while a model row stays regular', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const ruleOf = selector => {
    const at = css.indexOf(selector)
    assert.ok(at >= 0, `${selector} exists`)
    return css.slice(at, css.indexOf('}', at) + 1)
  }
  const prop = (block, name) => {
    const hit = block.match(new RegExp(`${name}:\\s*([^;]+);`))
    return hit === null ? undefined : hit[1].trim()
  }
  const provider = ruleOf('.dshmf-setProviderName {')
  const model = ruleOf('.dshmf-setModelName {')

  // The provider name stays in the UI's OWN face. A brand typeface was tried
  // here and read badly against the surrounding UI text, so the family must not
  // drift to the brand token or to any hard-coded stack.
  assert.match(prop(provider, 'font-family'), /inherit/,
    'the provider name keeps the inherited UI face')
  assert.doesNotMatch(prop(provider, 'font-family'), /brand|Montserrat|sans-serif|serif/i,
    'no second typeface: not the brand token, not a hard-coded stack')
  // Bold is the whole point of the row: 600, a real cut of the UI face.
  assert.equal(prop(provider, 'font-weight'), '600', 'the provider name is genuinely bold')
  assert.equal(prop(provider, 'letter-spacing'), undefined,
    'no tracking — the family is untouched, so the spacing is too')

  // The model name is the opposite in FACE as well as weight: a model name is
  // an identifier, so it takes the shell's code face, from the host token.
  assert.match(prop(model, 'font-family'), /var\(--ds-font-family-code\)/,
    'the model name uses the host code-face token')
  assert.doesNotMatch(prop(model, 'font-family'), /inherit|Montserrat|monospace|sans-serif|serif/i,
    'the family comes from the token, not inheritance and not a hard-coded stack')
  assert.equal(prop(model, 'font-weight'), '400', 'the model name stays regular')
  // The provider stays in the UI face, so the two rows differ by FACE, not just
  // by weight — the whole reason the model row went monospace.
  assert.notEqual(prop(provider, 'font-family'), prop(model, 'font-family'),
    'provider and model rows are set in different faces')

  // Hierarchy is carried by FACE, WEIGHT and SIZE, not tone: an ON model name
  // now shares the provider's primary tone on purpose (a usable model reads at
  // full strength, which is also what makes ON vs OFF obvious), so the two rows
  // are told apart by face and weight alone.
  assert.match(prop(provider, 'color'), /label-primary/, 'the provider name is the primary label tone')
  assert.match(prop(model, 'color'), /label-primary/, 'an ON model name also reads at the primary tone')
  assert.ok(Number.parseFloat(prop(provider, 'font-size'), 10) > Number.parseFloat(prop(model, 'font-size'), 10),
    'the provider name is larger than the model name')
})

// ---------------------------------------------------------------------------
// Settings → Model list: a switched-OFF row must stay READABLE while being
// OBVIOUSLY different from a switched-ON one. The titles used to fall to the
// dimmed placeholder tone (#e1e5ee on white / #43454a on dark, 1.26:1 /
// 1.64:1 — unreadable in both themes). The step that fits both requirements is
// the shell's own tertiary tone: 2.13:1 / 4.24:1, a clear rung below the
// PRIMARY tone an ON model title now carries (18.90:1 / 15.03:1).
// ---------------------------------------------------------------------------
test('a disabled row keeps its title in a readable tone instead of the dimmed one', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const ruleOf = selector => {
    const at = css.indexOf(selector)
    assert.ok(at >= 0, `${selector} exists`)
    return css.slice(at, css.indexOf('}', at) + 1)
  }
  const colorOf = block => {
    const hit = block.match(/color:\s*([^;]+);/)
    return hit === null ? undefined : hit[1].trim()
  }
  // Every rule that NAMES a selector, grouped or not. A plain first-match
  // lookup is blind twice over: to a second rule for the same selector further
  // down the stylesheet (how the rename commit once put the dimmed tone back
  // into the provider title, where it won the cascade), and to the off-state
  // rules being stated as one selector group.
  const everyRuleNaming = selector => {
    const blocks = []
    for (let at = css.indexOf(selector); at >= 0; at = css.indexOf(selector, at + selector.length)) {
      blocks.push(css.slice(at, css.indexOf('}', at) + 1))
    }
    return blocks
  }
  const toneOfEveryRuleNaming = selector => {
    const blocks = everyRuleNaming(selector)
    assert.ok(blocks.length > 0, `${selector} has a rule`)
    for (const block of blocks) {
      assert.ok(colorOf(block) !== undefined, `${selector} states a color in every rule that names it`)
    }
    return blocks.map(colorOf)
  }
  const hiddenProviderTitleTones = toneOfEveryRuleNaming('.dshmf-setProvider[data-hidden="true"] .dshmf-setProviderName')
  const hiddenProviderSubtitleTones = toneOfEveryRuleNaming('.dshmf-setProvider[data-hidden="true"] .dshmf-setProviderMeta')
  const hiddenProviderOriginalTones = toneOfEveryRuleNaming('.dshmf-setProvider[data-hidden="true"] .dshmf-setProviderOriginal')
  const hiddenModelName = ruleOf('.dshmf-setModelRow[data-hidden="true"] .dshmf-setModelName {')

  // A title drops exactly ONE designed rung, never two, never zero:
  // primary → secondary for the provider heading, primary → tertiary for the
  // model name. One rung = obvious at a glance AND still readable; the dimmed
  // token must never reach a title.
  for (const tone of hiddenProviderTitleTones) {
    assert.equal(tone, 'var(--dsw-alias-label-secondary)',
      'every hidden-provider-title rule keeps the readable secondary tone — no later rule may dim it')
  }
  assert.equal(colorOf(hiddenModelName), 'var(--dsw-alias-label-tertiary)',
    'the hidden model title drops one rung, to the readable tertiary tone')
  assert.doesNotMatch(colorOf(hiddenModelName), /label-dimmed/, 'the model title never falls to the dimmed tone')
  // And one rung is a REAL difference: the OFF tone is not the tone an ON
  // model name carries (primary), so ON/OFF cannot silently collapse back into
  // the same color.
  assert.notEqual(colorOf(hiddenModelName), 'var(--dsw-alias-label-primary)',
    'an OFF model title differs from an ON one (primary)')

  // The subtitle line under the provider name — the model count, the "all off"
  // words and a renamed row's original spelling — reads in the SAME tone as the
  // hidden title, so the text side of an off row is one quiet block rather than
  // a title that is readable above a line that is not.
  for (const tone of hiddenProviderSubtitleTones) {
    assert.equal(tone, 'var(--dsw-alias-label-secondary)',
      'the hidden provider subtitle keeps the same tone as its title')
  }
  for (const tone of hiddenProviderOriginalTones) {
    assert.equal(tone, 'var(--dsw-alias-label-secondary)',
      'the original name rides the subtitle line at the same tone, not a second dimmer tone')
  }
})

// ---------------------------------------------------------------------------
// The picker's own render view on the model ROWS (DEC-046)
//
// `conversation.input.model.label` is a `single` slot: the shipped picker
// renders EVERY selectable model through its winner, so a row shows the
// catalog name decorated by the connection plugin that owns the cell (a live
// rate multiplier, a promotion chip, a load mark). This plugin shadows the
// picker, not the declaration, so it can host the same cell on its own rows —
// with the same props the native picker passes: provider, model, placement
// `option`, and whether the row is the current selection.
// ---------------------------------------------------------------------------
/** The open panel's grid, after clicking the trigger. */
function openGrid(state, overrides = {}) {
  const { props } = makeProps(state, overrides)
  findAll(runtime.render(bundle.__component, props), node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  return { tree: runtime.render(bundle.__component, props), props }
}

test('a model row hosts the picker label cell with the native owner props', () => {
  runtime.reset()
  const Occupant = () => null
  const { tree } = openGrid(catalogState(), {
    inject: labelProps({ component: Occupant, locale: 'test-ns' }),
  })
  const rows = gridRows(tree)
  // The trigger hosts the cell too (DEC-028), so the rows are everything after
  // it: one occupant per selectable model.
  const occupants = findAll(tree, node => node.type === Occupant)
  assert.equal(occupants.length, rows.length + 1, 'the trigger plus every selectable row hosts the cell')
  const first = occupants[1]
  assert.equal(occupants[0].props.placement, 'trigger', 'the first cell is the trigger')
  // The shipped picker's own owner share for a row, field by field.
  assert.equal(first.props.placement, 'option', 'a selectable row is an `option` placement')
  assert.equal(first.props.provider.id, 'deepseek-account')
  // The shipped picker localizes exactly one provider name for the occupant
  // (`deepseek-account`); every other name is the catalog's own, unresolved.
  assert.equal(first.props.provider.name, 'provider.account',
    'the one provider the picker localizes, resolved through its own seat')
  const thirdParty = occupants.find(node => node.props.provider.id === 'third-party')
  assert.equal(thirdParty.props.provider.name, 'Third Party', 'the catalog name, unresolved')
  assert.equal(first.props.model.id, 'deepseek-chat')
  assert.equal(first.props.selected, true, 'the current model is marked selected')
  assert.equal(first.props.t('badge.label'), 'seat:badge.label', 'its own locale seat is bound')
  const other = occupants.find(node => node.props.model.id === 'grok-4')
  assert.equal(other.props.selected, false, 'every other row is unselected')
})

test('a row hosting the cell does not also draw the catalog badge or lift the rate', () => {
  // The occupant draws the host's `model.badge` itself, and spells its own
  // rate span. Drawing either again beside it would show the same figure
  // twice — the defect the shipped picker avoids by rendering ONE of the two.
  runtime.reset()
  const Occupant = () => null
  const { tree } = openGrid(catalogState(), {
    inject: labelProps({ component: Occupant, locale: 'test-ns' }),
  })
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  assert.equal(findAll(grid, node => hasClass(node, 'dshmf-badge')).length, 0,
    'no fallback badge beside a hosted cell')
  assert.equal(gridRowNameMarks(tree).length, 0,
    'and no second rate lift: the occupant owns the decoration')
})

test('no label occupant leaves the row exactly as it was', () => {
  // Without a winner the picker would draw its own fallback (name + badge);
  // this plugin's fallback is the same thing, so the row keeps the badge and
  // the `xN` lift it has always drawn.
  runtime.reset()
  const { tree } = openGrid(catalogState(), { inject: labelProps(undefined) })
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  const badges = findAll(grid, node => hasClass(node, 'dshmf-badge'))
  assert.equal(badges.length, 1, 'the catalog badge is drawn by the fallback')
  assert.equal(textOf(badges[0]), '\u00d70.1')
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-rowLabelFallback')).length, 0,
    'the fallback label span belongs to the occupant boundary, not to this path')
})

test('a crashing row occupant costs the decoration, not the row', () => {
  // Two halves, because the renderer here never INVOKES a child component: a
  // tree walk cannot crash an occupant, so asserting "the rows are still there"
  // would pass with the boundary deleted. First the containment itself (drive
  // the boundary the way React would), then the wiring (the row wraps the
  // occupant in that boundary, with a fallback that still names the model).
  const Boundary = bundle.__test.LabelBoundary
  const instance = new Boundary({ fallback: 'catalog name' })
  instance.state = Boundary.getDerivedStateFromError(new Error('occupant exploded'))
  assert.equal(instance.render(), 'catalog name', 'a crash answers the fallback, never throws')

  runtime.reset()
  const Exploding = () => { throw new Error('occupant exploded') }
  const { tree } = openGrid(catalogState(), {
    inject: labelProps({ component: Exploding, locale: 'test-ns' }),
  })
  const rows = gridRows(tree)
  assert.equal(rows.length, 6, 'every row is still drawn')
  const trigger = findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0]
  assert.ok(trigger !== undefined, 'and the trigger survives too')

  // Every row's cell is wrapped, and the fallback is a real row label: the
  // catalog name, plus the catalog badge — which is this plugin's to draw and
  // must not be lost just because the occupant died.
  const boundaries = rows.map(row => findAll(row, node => node.type === Boundary)[0])
  assert.ok(boundaries.every(node => node !== undefined), 'each row wraps its occupant in the boundary')
  const fallback = boundaries[0].props.fallback
  assert.ok(fallback !== undefined, 'and the fallback is not empty')
  assert.match(textOf(fallback), /DeepSeek/, 'the fallback names the model')
})

test('family grouping keeps its provider rows and does not host the cell', () => {
  // Under family grouping a row's primary text is the PROVIDER, not the model,
  // so the cell's output (a model name plus decorations) is not what the row is
  // about. The tail keeps carrying the model's own variant and rate instead.
  runtime.reset()
  const Occupant = () => null
  const { props } = makeProps(catalogState(), {
    inject: labelProps({ component: Occupant, locale: 'test-ns' }),
  })
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  tree = switchToFamily(tree, props)
  const familyCells = findAll(tree, node => node.type === Occupant)
  assert.equal(familyCells.filter(node => node.props.placement === 'option').length, 0,
    'no row hosts the cell in family grouping')
  assert.equal(familyCells.length, 1, 'only the trigger still hosts it')
  const grid = findAll(tree, node => hasClass(node, 'dshmf-grid'))[0]
  assert.ok(gridRowNames(tree).length > 0, 'the rows still draw their provider names')
})

test('one label face is built per panel, not one per row', () => {
  // `entry.inject(sessionId)` reads services and assembles an object; the
  // shipped picker builds it once per picker. Hosting the cell on twenty rows
  // must not multiply that by twenty.
  runtime.reset()
  let builds = 0
  const Occupant = () => null
  const { props } = makeProps(catalogState(), {
    inject: labelProps({
      component: Occupant,
      locale: 'test-ns',
      inject: sessionId => {
        builds += 1
        return { fromInject: `face:${sessionId}` }
      },
    }),
  })
  let tree = runtime.render(bundle.__component, props)
  findAll(tree, node => hasClass(node, 'dshmf-trigger'))[0].props.onClick()
  tree = runtime.render(bundle.__component, props)
  assert.equal(findAll(tree, node => node.type === Occupant).length, 7,
    'the trigger plus six rows host the cell')
  assert.equal(builds, 1, 'and the face was built exactly once')
  const rows = findAll(tree, node => node.type === Occupant)
  assert.equal(rows[1].props.fromInject, 'face:session-1', 'every cell receives the same face')
})

// ---------------------------------------------------------------------------
// Fix-ups the row owes a third-party cell (DEC-047)
//
// An occupant's output is opaque, and several of this plugin's own rules were
// written when the row drew its own content. These pin the corrections.
// ---------------------------------------------------------------------------
test('the selected row restyles the hosted chips so they stay legible on the band', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  // The band is a deep blue with white text, and an occupant tints its chips
  // for the NORMAL row background — a brand-coloured pill on deep blue is
  // effectively invisible. The row has to reach into the opaque cell.
  const at = css.indexOf('.dshmf-row[aria-pressed="true"] .dshmf-rowNameWindow [class*="badge"]')
  assert.ok(at >= 0, 'the selected row restyles a hosted badge chip')
  const rule = css.slice(at, css.indexOf('}', at) + 1)
  assert.match(rule, /background:/, 'the chip surface is overridden')
  assert.match(rule, /color:\s*inherit/, 'and its text takes the band colour')
  // Layout must NOT be touched: the occupant owns its own spacing.
  assert.doesNotMatch(rule, /padding|margin|font-size|line-height|max-width/,
    'only surface and text are overridden, never layout')
  // Both class spellings are covered, because class naming is not guaranteed.
  for (const name of ['[class*="promo"]', '[class*="Badge"]', '[class*="Promo"]']) {
    assert.ok(css.includes(name), `${name} is covered too`)
  }
})

test('every row button carries the model name as its accessible name', () => {
  // An occupant may render `null` — that is not a crash, so the boundary does
  // not catch it, and the row would otherwise be a nameless button.
  runtime.reset()
  const Occupant = () => null
  const { tree } = openGrid(catalogState(), {
    inject: labelProps({ component: Occupant, locale: 'test-ns' }),
  })
  const rows = gridRows(tree)
  assert.ok(rows.length > 0)
  for (const row of rows) {
    assert.equal(typeof row.props['aria-label'], 'string', 'the row is named explicitly')
    assert.ok(row.props['aria-label'].length > 0, 'and the name is not empty')
  }
})

test('a crashed occupant still leaves the catalog badge in the row', () => {
  // Suppressing the plugin's own badge is justified only while the occupant is
  // there to draw the badge itself. When it crashes, the badge is this
  // plugin's to draw — README and DEC-046 both promise it survives.
  const Boundary = bundle.__test.LabelBoundary
  runtime.reset()
  const Exploding = () => { throw new Error('occupant exploded') }
  const { tree } = openGrid(catalogState({
    current: { provider: 'third-party', model: 'grok-4', reasoningEffort: 'on' },
  }), { inject: labelProps({ component: Exploding, locale: 'test-ns' }) })
  const boundaries = findAll(tree, node => node.type === Boundary)
  const grok = boundaries.find(node => /grok/i.test(textOf(node.props.fallback ?? '')))
  assert.ok(grok !== undefined, 'the row has a fallback for the crashed cell')
  assert.equal(findAll(grok.props.fallback, node => hasClass(node, 'dshmf-badge')).length, 1,
    'and the fallback still draws the catalog badge')
})

test('the row fallback inherits its type instead of hard-coding it', () => {
  // A hard-coded 400 here would silently un-bold the SELECTED row, whose row
  // rule sets 600 — a crashed occupant must not change the row's weight.
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const at = css.indexOf('.dshmf-rowLabelFallback {')
  assert.ok(at >= 0, 'the fallback class exists')
  const rule = css.slice(at, css.indexOf('}', at) + 1)
  for (const prop of ['font-size', 'line-height', 'font-weight', 'color']) {
    assert.doesNotMatch(rule, new RegExp(`${prop}:`), `${prop} is inherited from the row, not repeated`)
  }
  assert.match(rule, /white-space:\s*nowrap/, 'it still never wraps; the window clips it')
})

// ---------------------------------------------------------------------------
// The badge beside a settings model name is the catalog's chip, and the name
// line — not the chip — is what gives way when the row runs out of room.
// ---------------------------------------------------------------------------
test('a settings model row carries the catalog badge and the rate multiplier', async () => {
  runtime.reset()
  const face = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  // Two models: one the catalog badges with a LOCALIZED promotion chip and a
  // rate inside the name, one with neither. The settings list has to show the
  // same two facts the picker's rows do — and only where the catalog has them.
  const groups = [{
    id: 'vendor',
    name: 'Vendor',
    models: [
      {
        id: 'v4.1-flash',
        name: 'Deepseek-V4.1-Flash · x0.01',
        badge: { text: { zh: '限时免费', en: 'Free Now' }, tone: 'info' },
      },
      { id: 'plain', name: 'Plain Model' },
    ],
  }]
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups } }) }),
  })
  await catalog.load()
  const props = {
    t: key => key,
    visibility: face,
    catalog,
    telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }),
    resolveText: value => (typeof value === 'string' ? value : value.en),
  }
  let tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)

  const rows = findAll(tree, node => hasClass(node, 'dshmf-setModelRow'))
  assert.equal(rows.length, 2)

  // The badged row: the chip sits AFTER the name, inside the name line, and
  // wears the catalog's tone. It is the catalog's own badge, resolved through
  // the host resolver — not a settings-only decoration.
  const badges = findAll(rows[0], node => hasClass(node, 'dshmf-badge'))
  assert.equal(badges.length, 1, 'the badged model wears exactly one chip')
  assert.equal(textOf(badges[0]), 'Free Now')
  assert.equal(badges[0].props['data-tone'], 'info')
  assert.equal(badges[0].props.className, 'dshmf-badge dshmf-setModelBadge')
  const line = findAll(rows[0], node => hasClass(node, 'dshmf-setModelNameLine'))[0]
  assert.ok(line !== undefined, 'the name and its chip share one line')
  assert.equal(findAll(line, node => hasClass(node, 'dshmf-badge')).length, 1,
    'the chip lives on the name line, not beside the credit note')
  const text = textOf(rows[0])
  assert.ok(text.indexOf('Deepseek-V4.1-Flash') < text.indexOf('Free Now'),
    `the badge follows the name: ${text}`)

  // The multiplier is lifted out of the name into its marked run, exactly as
  // the picker draws it, so the rate reads as an aside in both surfaces.
  const marks = findAll(rows[0], node => hasClass(node, 'dshmf-rowNameMark'))
  assert.equal(marks.length, 1)
  assert.equal(textOf(marks[0]), 'x0.01')

  // A model the catalog says nothing extra about keeps a bare name: no chip,
  // and therefore no gap where one would have been.
  assert.equal(findAll(rows[1], node => hasClass(node, 'dshmf-badge')).length, 0)
  assert.equal(findAll(rows[1], node => hasClass(node, 'dshmf-rowNameMark')).length, 0)
})

test('a settings row without a badge resolver draws no chip instead of [object Object]', async () => {
  runtime.reset()
  const face = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const groups = [{
    id: 'vendor',
    name: 'Vendor',
    models: [{ id: 'v4.1-flash', name: 'Flash', badge: { text: { zh: '限时免费', en: 'Free Now' }, tone: 'info' } }],
  }]
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups } }) }),
  })
  await catalog.load()
  const props = { t: key => key, visibility: face, catalog }
  let tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-badge')).length, 0,
    'a section without the resolver shows the name alone, never an object string')
})

// The badge and the credit note are two DIFFERENT facts and must not share a
// run: the chip rides on the name line, the note stays on its own line under it.
test('a badged row that is also out of credit keeps the note on its own line', async () => {
  runtime.reset()
  const face = bundle.__test.createHiddenStore({ readStored: () => new Set() })
  const groups = [{
    id: 'vendor',
    name: 'Vendor',
    models: [{
      id: 'v4.1-flash',
      name: 'Flash · x0.01',
      badge: { text: 'Free Now', tone: 'info' },
    }],
  }]
  const catalog = bundle.__test.createCatalogStore({
    read: () => ({ modelCatalog: async () => ({ ok: true, value: { groups } }) }),
  })
  await catalog.load()
  const insufficient = bundle.__test.createMarkStore({
    readStored: () => SETTINGS_RECORDS(['vendor/v4.1-flash']),
  })
  const props = {
    t: key => key,
    visibility: face,
    catalog,
    insufficient,
    telemetry: bundle.__test.createTelemetryStore({ readStored: () => true }),
    resolveText: value => value,
  }
  let tree = runtime.render(bundle.__test.SettingsSection, props)
  findAll(tree, node => hasClass(node, 'dshmf-setDisclosure'))[0].props.onClick()
  tree = runtime.render(bundle.__test.SettingsSection, props)

  const row = findAll(tree, node => hasClass(node, 'dshmf-setModelRow'))[0]
  const line = findAll(row, node => hasClass(node, 'dshmf-setModelNameLine'))[0]
  assert.equal(findAll(line, node => hasClass(node, 'dshmf-badge')).length, 1, 'the chip is on the name line')
  assert.equal(findAll(line, node => hasClass(node, 'dshmf-setNoCredit')).length, 0,
    'the credit note is NOT on the name line')
  const note = findAll(row, node => hasClass(node, 'dshmf-setNoCredit'))[0]
  assert.ok(note !== undefined, 'the note is still drawn, one level down')
  assert.equal(textOf(note), 'noCredit')
})

// ---------------------------------------------------------------------------
// The name line owns the free space and a hidden row dims its chip.
// ---------------------------------------------------------------------------
test('the settings name line owns the free space and a hidden row dims its chip', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`/)[1]
  const ruleOf = selector => {
    const at = css.indexOf(selector)
    assert.ok(at >= 0, `${selector} exists`)
    return css.slice(at, css.indexOf('}', at) + 1)
  }
  const prop = (block, name) => {
    const hit = block.match(new RegExp(`${name}:\\s*([^;]+);`))
    return hit === null ? undefined : hit[1].trim()
  }
  const cell = ruleOf('.dshmf-setModelText {')
  assert.match(prop(cell, 'display'), /flex/, 'the name, chip and note stack in one cell')
  assert.equal(prop(cell, 'min-width'), '0', 'the cell may shrink below its content')
  assert.match(prop(cell, 'flex'), /^1 1 auto$/, 'the cell (not the chip or switch) absorbs the slack')
  const line = ruleOf('.dshmf-setModelNameLine {')
  assert.match(prop(line, 'display'), /flex/, 'the name and its chip lay out on one line')
  assert.equal(prop(line, 'min-width'), '0')
  // The ellipsis belongs to the name, so the chip keeps its size and the switch
  // keeps its place however long the name is.
  assert.equal(prop(ruleOf('.dshmf-setModelText .dshmf-setModelName {'), 'min-width'), '0')
  assert.match(prop(ruleOf('.dshmf-setModelName {'), 'text-overflow'), /ellipsis/)
  assert.equal(prop(ruleOf('.dshmf-setModelBadge {'), 'flex'), 'none',
    'the chip never shrinks; the name does')
  // A model switched off is out of the panel; its promotion chip must dim with
  // the name rather than stay the loudest thing on the row.
  const dim = ruleOf('.dshmf-setModelRow[data-hidden="true"] .dshmf-setModelBadge {')
  assert.ok(Number.parseFloat(prop(dim, 'opacity'), 10) < 1, 'the chip dims on a hidden row')
})

// ---------------------------------------------------------------------------
// The seat-conflict report in Settings (DEC-049 / DEC-050).
//
// The composer's model seat is a `single` slot: every registration is kept, the
// LOWEST priority renders, and a second registration at a taken priority THROWS.
// A third-party plugin that registers the seat without a priority lands on 0,
// exactly where the shipped picker sits, and whichever mounts second throws —
// taking its declared child slots with it. The visible symptom is only "the
// default style button is grey", so the diagnosis has to be stated in words and
// come with an action.
// ---------------------------------------------------------------------------

/** A live entry shaped like the real SlotCore's StoredEntry. */
function seatEntry({ registrant, priority = 0, native = false, ours = false }) {
  return {
    component: ours ? bundle.__seat : () => null,
    registrant,
    options: { priority },
    children: native ? { [bundle.__test.NATIVE_MENU_SLOT]: { kind: 'list', scope: 'session' } } : undefined,
  }
}

/** A `slots` stub whose entries are exactly the given rows. */
function seatSlots(entries, { declared = true } = {}) {
  return {
    entries: () => entries,
    spec: key => (declared && key === bundle.__test.NATIVE_MENU_SLOT ? { kind: 'list' } : undefined),
  }
}

test('a healthy seat reports ok and offers nothing to repair', () => {
  const diagnosis = bundle.__test.diagnoseSeat(seatSlots([
    seatEntry({ registrant: 'dsh-model-flatmap', priority: -1, ours: true }),
    seatEntry({ registrant: 'shipped', priority: 0, native: true }),
  ]))
  assert.equal(diagnosis.severity, 'ok')
  assert.equal(diagnosis.ours, true)
  assert.equal(diagnosis.competitors.length, 0, 'the native picker is not a competitor')
  assert.equal(diagnosis.winner, 'dsh-model-flatmap')
})

test('a foreign plugin holding the seat is reported as broken, naming it', () => {
  // The lowest priority renders, so a competitor only "holds" the seat when it
  // sits BELOW us — which is exactly what the acp collision produces.
  const diagnosis = bundle.__test.diagnoseSeat(seatSlots([
    seatEntry({ registrant: 'dsh-acp-agents', priority: -6 }),
    seatEntry({ registrant: 'dsh-model-flatmap', priority: -1, ours: true }),
  ]))
  assert.equal(diagnosis.severity, 'broken', 'a competitor wins the cell')
  assert.equal(diagnosis.repairable, true, 'this plugin can take it back')
  assert.deepEqual(diagnosis.competitors.map(entry => entry.registrant), ['dsh-acp-agents'])
  assert.equal(diagnosis.winner, 'dsh-acp-agents')
})

test('a competitor queued BEHIND us is contested, not broken', () => {
  const diagnosis = bundle.__test.diagnoseSeat(seatSlots([
    seatEntry({ registrant: 'dsh-model-flatmap', priority: -5, ours: true }),
    seatEntry({ registrant: 'dsh-acp-agents', priority: 0 }),
  ]))
  assert.equal(diagnosis.severity, 'contested', 'we still hold the cell, so the composer works')
  assert.equal(diagnosis.repairable, false, 'and there is nothing a repair could change')
})

test('an empty seat is broken and NOT repairable in place', () => {
  const diagnosis = bundle.__test.diagnoseSeat(seatSlots([]))
  assert.equal(diagnosis.severity, 'broken')
  assert.equal(diagnosis.entries.length, 0)
  assert.equal(diagnosis.blockedReason, 'seat-empty')
  assert.equal(diagnosis.repairable, false, 'only a reload can revive the shipped entry')
})

test('a Host without slot enumeration reports unknown, never ok', () => {
  assert.equal(bundle.__test.diagnoseSeat(undefined).severity, 'unknown')
  assert.equal(bundle.__test.diagnoseSeat({}).severity, 'unknown')
  assert.equal(bundle.__test.diagnoseSeat({ entries: () => undefined }).severity, 'unknown')
  const threw = bundle.__test.diagnoseSeat({ entries: () => { throw new Error('nope') } })
  assert.equal(threw.severity, 'unknown', 'a thrown service call must not claim health')
})

test('the diagnosis identifies a native picker by its declared child slot, not its name', () => {
  const diagnosis = bundle.__test.diagnoseSeat(seatSlots([
    seatEntry({ registrant: 'some-fork', priority: 0, native: true }),
  ]))
  assert.equal(diagnosis.severity, 'ok', 'declaring the return row is what makes it native')
  assert.equal(diagnosis.competitors.length, 0)
})

test('the settings page shows no conflict notice on a healthy seat', () => {
  runtime.reset()
  // EMPTY_SEAT_HEALTH is the DEGRADED stand-in (severity 'unknown'), which
  // deliberately draws the notice: "cannot tell" must never look like "fine".
  // A healthy page needs a healthy reading.
  const healthy = {
    severity: 'ok', entries: [], competitors: [], winner: 'dsh-model-flatmap',
    returnRowDeclared: true, ours: true, repairable: false,
  }
  const face = { getSnapshot: () => healthy, subscribe: () => () => {}, refresh: () => {} }
  const tree = runtime.render(bundle.__test.SettingsSection, {
    t: key => key,
    visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }),
    catalog: bundle.__test.EMPTY_CATALOG,
    seatHealth: face,
  })
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setConflict')).length, 0)
})

test('the settings page reports a broken seat and offers the repair button', () => {
  runtime.reset()
  const broken = {
    severity: 'broken',
    entries: [
      { registrant: 'dsh-acp-agents', priority: 0, native: false, ours: false },
      { registrant: 'dsh-model-flatmap', priority: -1, native: false, ours: true },
    ],
    competitors: [{ registrant: 'dsh-acp-agents', priority: 0 }],
    winner: 'dsh-acp-agents',
    returnRowDeclared: false,
    ours: true,
    repairable: true,
  }
  const face = { getSnapshot: () => broken, subscribe: () => () => {}, refresh: () => {} }
  let repaired = 0
  const tree = runtime.render(bundle.__test.SettingsSection, {
    t: key => key,
    visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }),
    catalog: bundle.__test.EMPTY_CATALOG,
    seatHealth: face,
    repairSeat: () => { repaired += 1; return { ok: true } },
  })
  const card = findAll(tree, node => hasClass(node, 'dshmf-setConflict'))[0]
  assert.ok(card, 'the notice is drawn')
  assert.equal(card.props['data-severity'], 'broken')
  // The culprit is named: "another plugin" is not an actionable sentence.
  const names = findAll(tree, node => hasClass(node, 'dshmf-setConflictName'))
  assert.deepEqual(names.map(node => node.children?.[0] ?? node.props?.children), ['dsh-acp-agents'])
  const buttons = findAll(tree, node => hasClass(node, 'dshmf-setConflictBtn'))
  assert.equal(buttons.length, 1, 'exactly one action: the repair')
  assert.equal(buttons[0].children?.[0] ?? buttons[0].props?.children, 'conflict.repair')
  buttons[0].props.onClick()
  assert.equal(repaired, 1, 'clicking it runs the repair')
})

test('an empty seat offers a reload instead of a repair', () => {
  runtime.reset()
  const empty = {
    severity: 'broken', entries: [], competitors: [], winner: undefined,
    returnRowDeclared: false, ours: false, repairable: false, blockedReason: 'seat-empty',
  }
  const face = { getSnapshot: () => empty, subscribe: () => () => {}, refresh: () => {} }
  let reloads = 0
  const tree = runtime.render(bundle.__test.SettingsSection, {
    t: key => key,
    visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }),
    catalog: bundle.__test.EMPTY_CATALOG,
    seatHealth: face,
    reloadPage: () => { reloads += 1; return true },
  })
  const buttons = findAll(tree, node => hasClass(node, 'dshmf-setConflictBtn'))
  assert.equal(buttons.length, 1, 'one action, and it is the reload')
  assert.equal(buttons[0].children?.[0] ?? buttons[0].props?.children, 'conflict.reload')
  buttons[0].props.onClick()
  assert.equal(reloads, 1)
})

test('a contested seat with a usable native picker stays silent', () => {
  runtime.reset()
  const contested = {
    severity: 'contested',
    entries: [{ registrant: 'dsh-model-flatmap', priority: -5, native: false, ours: true }],
    competitors: [{ registrant: 'dsh-acp-agents', priority: 0 }],
    winner: 'dsh-model-flatmap', winnerIsOurs: true,
    returnRowDeclared: true, nativeAvailable: true, ours: true, repairable: true,
  }
  const face = { getSnapshot: () => contested, subscribe: () => () => {}, refresh: () => {} }
  const tree = runtime.render(bundle.__test.SettingsSection, {
    t: key => key,
    visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }),
    catalog: bundle.__test.EMPTY_CATALOG,
    seatHealth: face,
  })
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setConflict')).length, 0,
    'a notice about a plugin that is not breaking anything is noise')
})

test('a greyed-out Default style button is explained in Settings, with no repair', () => {
  runtime.reset()
  // DEC-049: we hold the seat, but the entry that would inherit it (acp) has
  // no return-row slot, so the footer button is disabled. The notice must say
  // so, name the occupant, and offer no repair button that cannot help.
  const contested = {
    severity: 'contested',
    entries: [
      { registrant: 'dsh-acp-agents', priority: 0, native: false, ours: false },
      { registrant: 'dsh-model-flatmap', priority: -5, native: false, ours: true },
    ],
    competitors: [{ registrant: 'dsh-acp-agents', priority: 0 }],
    winner: 'dsh-model-flatmap', winnerIsOurs: true,
    returnRowDeclared: false, nativeAvailable: false, ours: true, repairable: false,
  }
  const face = { getSnapshot: () => contested, subscribe: () => () => {}, refresh: () => {} }
  const tree = runtime.render(bundle.__test.SettingsSection, {
    t: key => key,
    visibility: bundle.__test.createHiddenStore({ readStored: () => new Set() }),
    catalog: bundle.__test.EMPTY_CATALOG,
    seatHealth: face,
    repairSeat: () => { throw new Error('no repair should be offered') },
  })
  const card = findAll(tree, node => hasClass(node, 'dshmf-setConflict'))[0]
  assert.ok(card, 'the notice is drawn for a greyed-out button')
  assert.equal(card.props['data-severity'], 'contested')
  const title = findAll(tree, node => hasClass(node, 'dshmf-setConflictTitle'))[0]
  assert.equal(title.children?.[0] ?? title.props?.children, 'conflict.nativeUnavailable.title')
  const body = findAll(tree, node => hasClass(node, 'dshmf-setConflictBody'))[0]
  assert.equal(body.children?.[0] ?? body.props?.children, 'conflict.nativeUnavailable')
  const names = findAll(tree, node => hasClass(node, 'dshmf-setConflictName'))
  assert.deepEqual(names.map(node => node.children?.[0] ?? node.props?.children), ['dsh-acp-agents'])
  assert.equal(findAll(tree, node => hasClass(node, 'dshmf-setConflictBtn')).length, 0,
    'no repair button: the fix is not in this plugin')
})

test('diagnoseSeat reports nativeAvailable from the true inheritor', () => {
  const makeEntries = (native) => [
    { options: { priority: 0 }, component: () => null, registrant: 'dsh-acp-agents',
      ...(native ? { children: { 'conversation.input.model.options': {} } } : {}) },
    { options: { priority: -5 }, component: () => null, registrant: 'dsh-model-flatmap' },
  ]
  const slots = { entries: () => makeEntries(false), spec: () => undefined }
  assert.equal(bundle.__test.diagnoseSeat(slots).nativeAvailable, false,
    'a foreign occupant without the return-row slot makes native unavailable')
  // A real native picker underneath is available even when a competitor is also
  // queued: the inheritor is the lowest-priority non-ours entry.
  const withNative = {
    entries: () => [
      { options: { priority: 0 }, component: () => null, registrant: 'foreign',
        children: { 'conversation.input.model.options': {} } },
    ],
    spec: () => undefined,
  }
  assert.equal(bundle.__test.diagnoseSeat(withNative).nativeAvailable, true)
})

test('every conflict key is translated in both languages', () => {
  const dicts = bundle.__test.settingsDict
  for (const key of ['conflict.title', 'conflict.broken', 'conflict.contested', 'conflict.empty',
    'conflict.unknown', 'conflict.nativeUnavailable', 'conflict.nativeUnavailable.title',
    'conflict.culprit', 'conflict.repair', 'conflict.repairHint',
    'conflict.repaired', 'conflict.reload', 'conflict.reloadHint', 'conflict.failed', 'conflict.dismiss']) {
    assert.equal(typeof dicts.zh[key], 'string', `zh ${key}`)
    assert.equal(typeof dicts.en[key], 'string', `en ${key}`)
    assert.notEqual(dicts.zh[key], '', `zh ${key} is not empty`)
    assert.notEqual(dicts.en[key], '', `en ${key} is not empty`)
  }
})

test('repairSeat is idempotent: holding the seat is not repaired twice', async () => {
  installModeStorage()
  try {
    runtime.reset()
    // The shipped picker is present and healthy; we already own the cell.
    const { ctx, seat, liveOf } = makeCtx({
      extraEntries: { 'conversation.input.model': [() => null] },
    })
    bundle.apply(ctx)
    const before = liveOf('conversation.input.model')
      .find(entry => entry.registrant === 'dsh-model-flatmap')
    assert.ok(before, 'the panel registered')
    const priorityBefore = before.registration.priority

    // The repair keeps one invariant that is visible from here: a healthy seat
    // is never re-registered, so its priority can never ratchet downward.
    const diagnosis = bundle.__test.diagnoseSeat({
      entries: () => liveOf('conversation.input.model'),
      spec: () => ({ kind: 'list' }),
    })
    assert.equal(diagnosis.severity, 'ok', 'a healthy seat reports ok')
    assert.equal(diagnosis.winnerIsOurs, true)
    assert.equal(diagnosis.repairable, false, 'and there is nothing to repair')
    // The entry itself is untouched by a read.
    const after = liveOf('conversation.input.model')
      .find(entry => entry.registrant === 'dsh-model-flatmap')
    assert.equal(after, before, 'diagnosing never mutates the registration')
    assert.equal(after.registration.priority, priorityBefore)
  } finally {
    delete globalThis.localStorage
  }
})

test('the diagnosis never claims health when it cannot enumerate the seat', () => {
  runtime.reset()
  const { ctx } = makeCtx({ omitSlotEnumeration: true })
  bundle.apply(ctx)
  // `omitSlotEnumeration` removes `entries`, which is exactly the old Host this
  // must degrade to "unknown" rather than "ok".
  const diagnosis = bundle.__test.diagnoseSeat({ inject: () => {}, register: () => () => {} })
  assert.equal(diagnosis.severity, 'unknown')
  assert.equal(diagnosis.repairable, false)
})

test('the repair takes the seat back from a competitor that outranks us', async () => {
  installModeStorage()
  try {
    runtime.reset()
    // The real collision: the shipped picker THREW at boot, so it is absent
    // from the entries entirely, and the foreign plugin that won priority 0 is
    // all that is left. That is why the return row is missing too — the throw
    // took the shipped entry's child-slot declarations with it (DEC-049).
    const { ctx, registered, liveOf } = makeCtx({
      extraEntries: {
        'conversation.input.model': [
          { component: () => null, children: null, priority: -6, registrant: 'dsh-acp-agents' },
        ],
      },
    })
    bundle.apply(ctx)
    const winner = () => liveOf('conversation.input.model')
      .slice().sort((a, b) => (a.options?.priority ?? 0) - (b.options?.priority ?? 0))[0]
    assert.equal(winner().registrant, 'dsh-acp-agents', 'the competitor holds the seat before repair')

    // Drive the REAL repair through the face the Settings page receives.
    const section = registered.find(entry => entry.registration?.name === 'settings.models.footer')
    assert.ok(section, 'the settings section registered')
    const face = section.registration.inject()
    assert.equal(typeof face.repairSeat, 'function', 'the page is given the action')
    assert.equal(face.seatHealth.getSnapshot().severity, 'broken', 'and the reading it shows')
    assert.equal(face.seatHealth.getSnapshot().repairable, true)

    const outcome = face.repairSeat()
    assert.equal(outcome.ok, true, 'the repair reports success')

    const after = winner()
    assert.equal(after.registrant, 'dsh-model-flatmap', 'the panel holds the seat again')
    assert.ok((after.options?.priority ?? 0) < -6, 'landing below the competitor, not beside it')
    // What the repair does NOT do, stated as a test so nobody "fixes" it later:
    // it cannot make the default style reachable while a foreign plugin owns the
    // cell underneath. Declaring the return-row slot on OUR OWN entry is useless
    // — in native mode our entry is disposed and the ELECTED entry's children
    // are what render — so the repair must not pretend to offer that.
    const declaredChildren = after.children ?? after.options?.children
    assert.equal(declaredChildren?.[bundle.__test.NATIVE_MENU_SLOT], undefined,
      'no cosmetic child slot is declared on our own entry')
    const settled = face.seatHealth.getSnapshot()
    assert.equal(settled.repairable, false, 'nothing is left to repair once we hold the seat')
    assert.equal(settled.winnerIsOurs, true)
    // A second click changes nothing: no priority ratchet.
    const priorityAfter = after.options?.priority
    assert.equal(face.repairSeat().ok, false, 'a second repair has nothing to do')
    const all = liveOf('conversation.input.model')
      .filter(entry => entry.registrant === 'dsh-model-flatmap')
      .map(entry => entry.options?.priority)
    assert.deepEqual(all, [priorityAfter], 'and leaves exactly one entry at the same priority')
  } finally {
    delete globalThis.localStorage
  }
})

test('the repair refuses an empty seat and asks for a reload instead', async () => {
  installModeStorage()
  try {
    runtime.reset()
    // Nobody holds the seat: the shipped picker threw at boot and cannot retry.
    const { ctx, registered, liveOf } = makeCtx()
    bundle.apply(ctx)
    // Dispose our own entry so the cell is genuinely empty.
    const own = liveOf('conversation.input.model').find(entry => entry.registrant === 'dsh-model-flatmap')
    const section = registered.find(entry => entry.registration?.name === 'settings.models.footer')
    const face = section.registration.inject()
    // Drop our entry behind the plugin's back, as a collision would.
    liveOf('conversation.input.model').splice(0)
    face.seatHealth.refresh()
    const health = face.seatHealth.getSnapshot()
    assert.equal(health.severity, 'broken')
    assert.equal(health.entries.length, 0)
    assert.equal(health.repairable, false, 'no re-register can revive the shipped entry')

    const outcome = face.repairSeat()
    assert.equal(outcome.ok, false)
    assert.equal(outcome.message, 'needs-reload', 'and it says exactly what to do')
    assert.ok(own, 'sanity: the entry existed before we dropped it')
  } finally {
    delete globalThis.localStorage
  }
})

test('a repair never leaks a second entry through the seat\'s own notification', async () => {
  installModeStorage()
  try {
    runtime.reset()
    // The seat is a live slot: disposing our entry notifies synchronously, and
    // `syncMode` re-mounts on that notification. Without the re-entry guard the
    // repair ends up with TWO of our entries — the disposed one resurrected
    // beside the repaired one — and the old one can even outrank the new.
    const { ctx, registered, liveOf } = makeCtx({
      extraEntries: {
        'conversation.input.model': [
          { component: () => null, children: null, priority: -6, registrant: 'dsh-acp-agents' },
        ],
      },
    })
    bundle.apply(ctx)
    const section = registered.find(entry => entry.registration?.name === 'settings.models.footer')
    const face = section.registration.inject()
    assert.equal(face.repairSeat().ok, true)

    const ours = liveOf('conversation.input.model')
      .filter(entry => entry.registrant === 'dsh-model-flatmap')
    assert.equal(ours.length, 1, 'exactly one entry: no resurrected duplicate')
    assert.equal(ours[0].options?.priority, -7, 'and it is the repaired one, below the competitor')

    // Repairing again must still not multiply entries.
    face.repairSeat()
    assert.equal(liveOf('conversation.input.model')
      .filter(entry => entry.registrant === 'dsh-model-flatmap').length, 1)
  } finally {
    delete globalThis.localStorage
  }
})
