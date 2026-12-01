// Static route table and navigation sites. Routes are declarations; navigations
// are call sites that jump to a path. Both come from source only — no router
// library is executed and no runtime URL is observed.
//
// Same honesty rules as the element index: only statically decidable facts are
// recorded. Dynamic paths (template strings with runtime holes, function
// results) are kept as expressions with certainty:'partial', never guessed.

// Router navigation APIs, by receiver shape.
//   receiver navigation object: router.push('/x') / navigate('/x')
//   window.location: location.href = '/x' (assignment, handled separately),
//                    location.assign('/x') / location.replace('/x')
const NAV_KEYS = new Set(['push', 'replace', 'assign']);
// Literal-ish navigation targets: string literals only. Template literals with
// holes stay partial; identifiers are not resolved here.
function literalPath(value) {
  return typeof value === 'string' && value.length ? value : null;
}

// Build path pattern of a statically known route target:
//   '/users'         -> '/users'
//   '/users/'+id     -> '/users/{arg0}' when id is an input (route param)
// The analyzer value graph already encodes inputs; accept a callback to ask.
export function collectRoutes(modules, evaluateIn) {
  const routes = [];
  const navigations = [];

  for (const mod of modules.values()) {
    for (const p of mod.paths) {
      const n = p.node;
      if (n.type !== 'CallExpression' || !n.callee) continue;

      // --- Route declarations -------------------------------------------------
      // createBrowserRouter([{path:'/x',element:<Y/>}]) / createHashRouter(...)
      // createRouter({routes:[{path,component}]})               (vue-router 4)
      // new VueRouter({routes:[...]})                           (vue-router 3)
      const callee = n.callee;
      const chain = memberChain(callee);
      const head = chain.at(-1);
      const isRouterFactory = head === 'createBrowserRouter' || head === 'createHashRouter'
        || head === 'createRouter' || head === 'VueRouter';
      if (isRouterFactory && n.arguments.length) {
        const list = head.startsWith('createBrowser') || head.startsWith('createHash')
          ? n.arguments[0]
          : objectField(n.arguments[0], 'routes');
        for (const r of arrayElements(list)) {
          const path = literalPath(stringValue(objectField(r, 'path')));
          if (path === null) continue;
          const component = stringValue(objectField(r, 'component')) || stringValue(objectField(r, 'element')) || null;
          const children = arrayElements(objectField(r, 'children'));
          routes.push({path, component, framework: guessFramework(head), certainty: 'declaration', evidence: modEvidence(mod, n)});
          // Nested routes carry their own paths; record them too (relative to
          // the parent would need joining — recorded as declared, page
          // attribution joins them later).
          for (const child of children) {
            const cpath = literalPath(stringValue(objectField(child, 'path')));
            if (cpath === null) continue;
            routes.push({path: joinPaths(path, cpath), component: stringValue(objectField(child, 'component')) || stringValue(objectField(child, 'element')) || null, framework: guessFramework(head), certainty: 'declaration', evidence: modEvidence(mod, n)});
          }
        }
      }

      // --- Navigation call sites ----------------------------------------------
      // navigate('/x') | router.push('/x') | location.assign('/x')
      if ((callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression')) {
        const key = callee.computed ? null : propNameOf(callee);
        const receiverText = chain.slice(0, -1).join('.');
        if (NAV_KEYS.has(key) && isNavigationReceiver(receiverText)) {
          recordNavigation(navigations, mod, n, stringArg(n), key);
        }
      } else if (callee.type === 'Identifier' && n.arguments.length && callee.name === 'navigate') {
        // useNavigate() result captured in a const navigate — best effort on
        // the common name; the value graph resolves the real binding.
        const v = evaluateIn ? evaluateIn(callee, mod) : null;
        const target = v && (v.kind === 'external' || v.kind === 'navigate_fn') ? v : null;
        if (target) recordNavigation(navigations, mod, n, stringArg(n), 'push');
      }
    }
    // location.href = '/x' (assignment form)
    for (const p of mod.paths) {
      const n = p.node;
      if (n.type === 'AssignmentExpression' && n.left?.type === 'MemberExpression' && !n.left.computed) {
        const root = memberChain(n.left).join('.');
        if (root === 'location.href' || root === 'window.location.href') {
          recordNavigation(navigations, mod, n, staticString(n.right), 'href');
        }
      }
    }
  }
  return {routes, navigations};
}

// --- helpers -----------------------------------------------------------
function memberChain(node) {
  const parts = [];
  let cur = node;
  while (cur && (cur.type === 'MemberExpression' || cur.type === 'OptionalMemberExpression')) {
    parts.unshift(cur.computed ? '[computed]' : propNameOf(cur));
    cur = cur.object;
  }
  if (cur && cur.type === 'Identifier') parts.unshift(cur.name);
  return parts;
}
function propNameOf(m) {
  return m.property?.name ?? (m.property?.type === 'StringLiteral' ? m.property.value : null);
}
function isNavigationReceiver(text) {
  if (!text) return false;
  return /^(?:window\.)?(?:router|history|location)(?:\.[a-zA-Z_$][\w$]*)?$/.test(text)
    || /^(?:window\.)?location$/.test(text);
}
function stringArg(callNode) {
  if (!callNode.arguments.length) return null;
  return staticString(callNode.arguments[0]);
}
function staticString(n) {
  if (!n) return null;
  if (n.type === 'StringLiteral') return n.value;
  if (n.type === 'TemplateLiteral' && n.quasis.length === 1) return n.quasis[0].value.cooked;
  // '/users/' + id  →  keep as partial expression string when not literal
  return null;
}
function arrayElements(n) {
  return n?.type === 'ArrayExpression' ? n.elements.filter(Boolean) : [];
}
function objectField(n, name) {
  if (n?.type !== 'ObjectExpression') return null;
  for (const p of n.properties) {
    // Babel uses ObjectProperty (not the spec name Property).
    if ((p.type === 'ObjectProperty' || p.type === 'Property') && !p.computed
      && (p.key.name === name || p.key.value === name)) return p.value;
  }
  return null;
}
function stringValue(n) {
  if (!n) return null;
  if (n.type === 'StringLiteral') return n.value;
  if (n.type === 'TemplateLiteral' && n.quasis.length === 1) return n.quasis[0].value.cooked;
  if (n.type === 'Identifier') return n.name; // component reference name
  if (n.type === 'MemberExpression') return propNameOf(n); // App.Users
  // react-router: element: <Users/>  → the component is the JSX tag name.
  if (n.type === 'JSXElement') return n.openingElement?.name?.name || null;
  if (n.type === 'JSXFragment') return null;
  return null;
}
function guessFramework(head) {
  if (head === 'VueRouter' || head === 'createRouter') return 'vue';
  return 'react';
}
function joinPaths(parent, child) {
  if (!parent) return child;
  if (child.startsWith('/')) return child;
  return parent.replace(/\/+$/, '') + '/' + child;
}
function modEvidence(mod, n) {
  const loc = n.loc?.start;
  return {path: mod.path, start: loc?.line || 1, end: n.loc?.end?.line || loc?.line || 1};
}
function recordNavigation(out, mod, n, target, kind) {
  if (target === null || target === undefined) {
    // Dynamic target (template hole, concatenation, identifier): still a
    // navigation site. Record it as partial with the expression text so the
    // planner knows a jump happens even though the path is not static.
    const expr = n?.arguments?.[0] ? exprText(mod, n.arguments[0]) : (n?.right ? exprText(mod, n.right) : null);
    if (expr === null) return;
    out.push({kind, target: null, expression: expr, certainty: 'partial', framework: 'any', evidence: modEvidence(mod, n)});
    return;
  }
  out.push({
    kind,
    target,
    certainty: 'literal',
    framework: 'any',
    evidence: modEvidence(mod, n)
  });
}
function exprText(mod, n) {
  if (!n || !mod?.code || n.start == null) return null;
  const slice = mod.code.slice(n.start, n.end);
  return slice.length <= 120 ? slice : null;
}
