import { AtRule, Rule } from 'postcss'
import parser from 'postcss-selector-parser'

/**
 * Run a selector string through postcss-selector-parser
 */
function parse(rawSelector, rule) {
  let nodes
  try {
    parser(parsed => {
      nodes = parsed
    }).processSync(rawSelector)
  } catch (e) {
    if (rawSelector.includes(':')) {
      throw rule ? rule.error('Missed semicolon') : e
    } else {
      throw rule ? rule.error(e.message) : e
    }
  }
  return nodes.at(0)
}

/**
 * Marks "&" tokens that came from a parent selector inserted by replaceAmp()
 */
function markAmps(selector) {
  if (selector.type === 'nesting') {
    selector.fromParentSelector = true
  }
  if (selector.nodes) {
    selector.each(markAmps)
  }
}

function isOwnAmp(node) {
  return node.type === 'nesting' && !node.fromParentSelector
}

/**
 * Replaces one "&" token with the parent selector
 */
function replaceAmp(node, parent) {
  let clonedParent = parent.clone({})
  // The "&" inside the inserted parent belongs to the parent selector itself,
  // so it must not be replaced again while this selector is being merged
  markAmps(clonedParent)
  if (node.value !== '&') {
    node.replaceWith(parse(node.value.replace('&', clonedParent.toString())))
  } else {
    node.replaceWith(clonedParent)
  }
}

/**
 * Replaces the "&" token in a node's selector with the parent selector
 * similar to what SCSS does.
 *
 * Mutates the nodes list
 */
function interpolateAmpInSelector(nodes, parent) {
  let replaced = false
  nodes.each(node => {
    if (isOwnAmp(node)) {
      replaceAmp(node, parent)
      replaced = true
    } else if ('nodes' in node && node.nodes) {
      if (interpolateAmpInSelector(node, parent)) {
        replaced = true
      }
    }
  })
  return replaced
}

/**
 * Pseudo-classes which take a selector list
 */
const SELECTOR_LISTS = new Set([':has', ':is', ':not', ':where'])

/**
 * Replaces "&" inside :not() with the whole parent selector list, like Sass.
 * A copy for each parent selector would turn "neither .a nor .b"
 * into "not .a or not .b".
 *
 * Mutates the nodes list
 */
function replaceAmpsInNot(nodes, parents, negated = false) {
  let replaced = false
  nodes.each(node => {
    if (node.type !== 'pseudo') {
      return
    }
    let name = node.value.toLowerCase()
    let inside = negated || name === ':not'
    node.each(selector => {
      if (replaceAmpsInNot(selector, parents, inside)) {
        replaced = true
      }
      let amps = selector.nodes.filter(i => i.type === 'nesting')
      if (!inside || !SELECTOR_LISTS.has(name) || amps.length === 0) {
        return
      }
      let combos = [[]]
      for (let i = 0; i < amps.length; i++) {
        combos = combos.flatMap(combo => parents.map(p => [...combo, p]))
      }
      let list = combos.map(combo => {
        let copy = selector.clone()
        copy.nodes
          .filter(i => i.type === 'nesting')
          .forEach((amp, i) => replaceAmp(amp, combo[i]))
        return copy.toString().trim()
      })
      let space = node.index(selector) > 0 ? ' ' : ''
      let inserted = parser().astSync(space + list.join(', ')).nodes
      // These nodes were reparsed from a string, so mark the "&" tokens that
      // came from the parent selectors again
      inserted.forEach(markAmps)
      selector.replaceWith(...inserted)
      replaced = true
    })
  })
  return replaced
}

/**
 * Finds every "&" in a selector, including inside pseudo-classes
 */
function findAmps(node) {
  let amps = []
  node.walkNesting(amp => {
    if (!amp.fromParentSelector) {
      amps.push(amp)
    }
  })
  return amps
}

/**
 * Combines parent and child selectors, in a SCSS-like way
 */
function mergeSelectors(parent, child) {
  let merged = []
  let parents = parent.selectors.map(sel => parse(sel, parent))
  for (let parentNode of parents) {
    for (let selector of child.selectors) {
      if (!selector) {
        continue
      }
      let node = parse(selector, child)
      let replacedInNot = replaceAmpsInNot(node, parents)
      let ampsLeft = false
      node.walkNesting(amp => {
        if (!amp.fromParentSelector) {
          ampsLeft = true
        }
      })
      // Without "&" outside :not(), every parent selector gives the same result
      if (replacedInNot && !ampsLeft && parentNode !== parents[0]) {
        continue
      }
      let amps = findAmps(node)
      if (amps.length > 1) {
        // Like in Sass, every "&" after the first one takes each parent selector
        let combos = [[parentNode]]
        for (let i = 1; i < amps.length; i++) {
          combos = combos.flatMap(combo => parents.map(p => [...combo, p]))
        }
        for (let combo of combos) {
          let copy = node.clone()
          findAmps(copy).forEach((amp, i) => replaceAmp(amp, combo[i]))
          merged.push(copy.toString())
        }
        continue
      }
      let replaced = interpolateAmpInSelector(node, parentNode) || replacedInNot
      if (!replaced) {
        node.prepend(parser.combinator({ value: ' ' }))
        node.prepend(parentNode.clone({}))
      }
      merged.push(node.toString())
    }
  }
  return merged
}

/**
 * Move a child and its preceding comment(s) to after "after"
 */
function breakOut(child, currentNode) {
  if (child.prev()?.type !== 'comment') {
    currentNode.after(child)
    return child
  }

  let prevNode = child.prev()

  /* Checking that the comment "describes" the rule following. Like this:
    /* comment about the rule below *\
    .rule {}
  */
  let regexp = /[*]\/ *\n.*{/

  if (child.parent.toString().match(regexp)) {
    currentNode.after(child).after(prevNode)
  } else {
    currentNode.after(child)
  }

  return child
}

function createFnAtruleChilds(bubble) {
  return function atruleChilds(rule, atrule, bubbling, mergeSels = bubbling) {
    let children = []
    let groups = []
    atrule.each(child => {
      if (child.type === 'rule' && bubbling) {
        if (mergeSels) {
          child.selectors = mergeSelectors(rule, child)
        }
        // Declarations after a nested rule stay after it, like outside at-rules
        if (children.length) {
          groups.push(children)
          children = []
        }
      } else if (child.type === 'atrule' && child.nodes) {
        if (bubble[child.name]) {
          atruleChilds(rule, child, mergeSels)
        } else if (atrule[ROOT_RULE_MERGE_SEL] !== false) {
          children.push(child)
        }
      } else {
        children.push(child)
      }
    })
    if (children.length) groups.push(children)
    if (bubbling) {
      for (let group of groups) {
        let clone = rule.clone({ nodes: [] })
        group[0].before(clone)
        for (let child of group) {
          clone.append(child)
        }
      }
    }
  }
}

function pickDeclarations(selector, declarations, after) {
  let parent = new Rule({
    nodes: [],
    selector
  })
  parent.append(declarations)
  after.after(parent)
  return parent
}
function pickAndClearDeclarations(
  ruleSelector,
  declarations,
  after,
  clear = true
) {
  if (!declarations.length) return [after, declarations]
  after = pickDeclarations(ruleSelector, declarations, after)
  if (clear) declarations = []
  return [after, declarations]
}

function atruleNames(defaults, custom = '') {
  let names = defaults.concat(custom)
  let list = Object.create(null)
  for (let name of names) {
    list[name.replace(/^@/, '')] = true
  }
  return list
}

function parseRootRuleParams(params) {
  params = params.trim()
  let braceBlock = params.match(/^\((.*)\)$/)
  if (!braceBlock) {
    return { selector: params, type: 'basic' }
  }
  let bits = braceBlock[1].match(/^(with(?:out)?):(.+)$/)
  if (bits) {
    let allowlist = bits[1] === 'with'
    let rules = Object.fromEntries(
      bits[2]
        .trim()
        .split(/\s+/)
        .map(name => [name, true])
    )
    if (allowlist && rules.all) {
      return { type: 'noop' }
    }
    let escapes = rule => !!rules[rule]
    if (rules.all) {
      escapes = () => true
    } else if (allowlist) {
      escapes = rule => (rule === 'all' ? false : !rules[rule])
    }

    return {
      escapes,
      type: 'withrules'
    }
  }
  // Unrecognized brace block
  return { type: 'unknown' }
}

function getAncestorRules(leaf) {
  let lineage = []
  let parent = leaf.parent

  while (parent && parent instanceof AtRule) {
    lineage.push(parent)
    parent = parent.parent
  }
  return lineage
}

function unwrapRootRule(rule) {
  let escapes = rule[ROOT_RULE_ESCAPES]

  if (!escapes) {
    rule.after(rule.nodes)
  } else {
    let nodes = rule.nodes

    let topEscaped
    let topEscapedIdx = -1
    let breakoutLeaf
    let breakoutRoot
    let clone

    let lineage = getAncestorRules(rule)
    lineage.forEach((parent, i) => {
      if (escapes(parent.name)) {
        topEscaped = parent
        topEscapedIdx = i
        breakoutRoot = clone
      } else {
        let oldClone = clone
        clone = parent.clone({ nodes: [] })
        if (oldClone) clone.append(oldClone)
        breakoutLeaf = breakoutLeaf || clone
      }
    })

    if (!topEscaped) {
      rule.after(nodes)
    } else if (!breakoutRoot) {
      topEscaped.after(nodes)
    } else {
      let leaf = breakoutLeaf
      leaf.append(nodes)
      topEscaped.after(breakoutRoot)
    }

    if (rule.next() && topEscaped) {
      let restRoot
      lineage.slice(0, topEscapedIdx + 1).forEach((parent, i, arr) => {
        let oldRoot = restRoot
        restRoot = parent.clone({ nodes: [] })
        if (oldRoot) restRoot.append(oldRoot)

        let nextSibs = []
        let child = arr[i - 1] || rule
        let next = child.next()
        while (next) {
          nextSibs.push(next)
          next = next.next()
        }
        restRoot.append(nextSibs)
      })
      if (restRoot) {
        let insert = breakoutRoot || nodes[nodes.length - 1]
        insert.after(restRoot)
      }
    }
  }

  let parent = rule.parent
  rule.remove()

  if (escapes) {
    // Remove at-rules which were left empty after escaping from them
    while (parent instanceof AtRule && parent.nodes.length === 0) {
      let next = parent.parent
      parent.remove()
      parent = next
    }
  }
}

const ROOT_RULE_MERGE_SEL = Symbol('rootRuleMergeSel')
const ROOT_RULE_ESCAPES = Symbol('rootRuleEscapes')

function normalizeRootRule(rule) {
  let { params } = rule
  let { escapes, selector, type } = parseRootRuleParams(params)
  if (type === 'unknown') {
    throw rule.error(
      `Unknown @${rule.name} parameter ${JSON.stringify(params)}`
    )
  }
  if (type === 'basic' && selector) {
    let selectorBlock = new Rule({ nodes: rule.nodes, selector })
    rule.removeAll()
    rule.append(selectorBlock)
  }
  rule[ROOT_RULE_ESCAPES] = escapes
  rule[ROOT_RULE_MERGE_SEL] = escapes ? !escapes('all') : type === 'noop'
}

const HAS_ROOT_RULE = Symbol('hasRootRule')

let nested = (opts = {}) => {
  let bubble = atruleNames(
    ['media', 'supports', 'layer', 'container', 'starting-style'],
    opts.bubble
  )
  let atruleChilds = createFnAtruleChilds(bubble)
  let unwrap = atruleNames(
    [
      'document',
      'font-face',
      'keyframes',
      '-webkit-keyframes',
      '-moz-keyframes'
    ],
    opts.unwrap
  )
  let rootRuleName = (opts.rootRuleName || 'at-root').replace(/^@/, '')
  let preserveEmpty = opts.preserveEmpty

  return {
    Once(root) {
      root.walkAtRules(rootRuleName, node => {
        normalizeRootRule(node)
        root[HAS_ROOT_RULE] = true
      })
    },

    postcssPlugin: 'postcss-nested',

    RootExit(root) {
      if (!root[HAS_ROOT_RULE]) return

      root.walkAtRules(rootRuleName, unwrapRootRule)
      root[HAS_ROOT_RULE] = false
    },

    Rule(rule) {
      let unwrapped = false
      let after = rule
      let copyDeclarations = false
      let declarations = []

      rule.each(child => {
        if (child.type === 'atrule') {
          ;[after, declarations] = pickAndClearDeclarations(
            rule.selector,
            declarations,
            after
          )

          if (child.name === rootRuleName) {
            copyDeclarations = true
            unwrapped = true
            atruleChilds(rule, child, true, child[ROOT_RULE_MERGE_SEL])
            after = breakOut(child, after)
          } else if (bubble[child.name]) {
            copyDeclarations = true
            unwrapped = true
            atruleChilds(rule, child, true)
            after = breakOut(child, after)
          } else if (unwrap[child.name]) {
            copyDeclarations = true
            unwrapped = true
            atruleChilds(rule, child, false)
            after = breakOut(child, after)
          } else if (copyDeclarations) {
            declarations.push(child)
          }
        } else if (child.type === 'decl') {
          if (copyDeclarations) {
            declarations.push(child)
          }
        } else if (child.type === 'rule') {
          ;[after, declarations] = pickAndClearDeclarations(
            rule.selector,
            declarations,
            after
          )

          copyDeclarations = true
          unwrapped = true
          child.selectors = mergeSelectors(rule, child)
          after = breakOut(child, after)
        }
      })

      pickAndClearDeclarations(rule.selector, declarations, after, false)

      if (unwrapped && preserveEmpty !== true) {
        rule.raws.semicolon = true
        if (rule.nodes.length === 0) rule.remove()
      }
    }
  }
}
nested.postcss = true

export default nested
