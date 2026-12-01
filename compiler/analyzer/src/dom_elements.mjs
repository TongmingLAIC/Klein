// Static index of interactive elements. Templates are never executed and no DOM
// is touched. Each element gets a deterministic id derived from its kind, the
// file that declares it, and a stable identity string, so repeated analyses of
// the same source produce the same ids.
//
// Why a separate module: the element index is consumed by three framework paths
// (React JSX, Vue/HTML templates, imperative jQuery) and must agree on identity
// and naming. Keeping the rules in one place is what makes the three paths
// comparable instead of three different vocabularies.
//
// Registration model (two-phase, no duplicates):
//   1. A structural pre-pass registers every template element.
//   2. The interpretive pass only *looks up* template elements; it never
//      registers them. Its lookup counter mirrors the pre-pass because both
//      traverse the same template AST in the same order.
//   3. Imperative jQuery bindings resolve by identity ('#id') and only
//      register when no template element matches (selector-only elements).
import {createHash} from 'node:crypto';

// Tags a user can act on, or that carry a value the request may read.
const TAG_KINDS = {
  button: 'button', a: 'link', form: 'form', input: 'input',
  select: 'select', textarea: 'textarea', option: 'option', label: 'label'
};
// input[type] refines the kind: a submit input is an action, not a value field.
const INPUT_KINDS = {
  submit: 'submit', image: 'submit', button: 'button', reset: 'reset',
  checkbox: 'checkbox', radio: 'radio', file: 'file', hidden: 'hidden'
};

export function elementId(kind, origin, identity) {
  const digest = createHash('sha256')
    .update([kind, origin || '', identity || ''].join('\u0000'))
    .digest('hex');
  return 'el_' + digest.slice(0, 12);
}

// Refine a tag into a kind. A bare <a> with no href is not a link.
export function kindFor(tag, attrs = {}) {
  const lower = String(tag || '').toLowerCase();
  if (lower === 'a') return attrs.href !== undefined ? 'link' : null;
  if (lower === 'input') return INPUT_KINDS[String(attrs.type || 'text').toLowerCase()] || 'input';
  return TAG_KINDS[lower] || null;
}

// Attribute values arrive as literals, with undefined for dynamic ones. Only
// literal values may become part of an identity, otherwise every element bound
// to the same expression would collide.
function literal(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// The ladder is ordered by how well a signal survives a refactor. Element text
// beats name/id because it is what the user and the model actually see.
// Attribute `value` is deliberately excluded: it can hold runtime data (hidden
// CSRF tokens, prefilled credentials) which must never enter a static name.
export function semanticName(attrs, text, fallback) {
  return literal(attrs['aria-label'])
    || literal(attrs.title)
    || literal(attrs.placeholder)
    || literal(text)
    || literal(attrs.name)
    || literal(attrs.id)
    || literal(fallback);
}

// Build the identity string and report which rung supplied it.
export function identityFor(attrs, text, tag, ordinal) {
  if (literal(attrs.id)) return {identity: '#' + literal(attrs.id), strength: 'id'};
  if (literal(attrs.name)) return {identity: '[name="' + literal(attrs.name) + '"]', strength: 'name'};
  const label = literal(attrs['aria-label']);
  if (label) return {identity: '[aria-label="' + label + '"]', strength: 'aria-label'};
  if (literal(text)) return {identity: tag + ':' + literal(text).slice(0, 60), strength: 'text'};
  return {identity: tag + ':#' + ordinal, strength: 'ordinal'};
}

export function createElementIndex() {
  const elements = [];
  const byId = new Map();
  const byIdentity = new Map();
  const ordinals = new Map();
  // Separate counter for interpretive-pass lookups. It advances in the same
  // traversal order as the pre-pass, so computed ordinals match exactly.
  const lookupOrdinals = new Map();

  function count(map, origin, tag) {
    const key = origin + '\u0000' + tag;
    const next = (map.get(key) || 0) + 1;
    map.set(key, next);
    return next;
  }

  // Register one interactive element (pre-pass or imperative fallback).
  // Returns its element_id, or null when the tag is not interactive.
  function register({tag, attrs = {}, text, framework, evidence, page = null, source = null, constraints = null}) {
    const kind = kindFor(tag, attrs);
    if (!kind) return null;
    const origin = evidence?.path || '';
    const ordinal = count(ordinals, origin, String(tag).toLowerCase());
    const {identity, strength} = identityFor(attrs, text, String(tag).toLowerCase(), ordinal);
    const id = elementId(kind, origin, identity);
    const element = {
      element_id: id,
      kind,
      tag: String(tag),
      framework,
      identity,
      identity_strength: strength,
      semantic_name: semanticName(attrs, text, kind + ' ' + ordinal),
      page,
      source,
      constraints: constraints || {},
      evidence
    };
    byId.set(id, element);
    elements.push(element);
    byIdentity.set(origin + '\u0000' + identity, element);
    return id;
  }

  // Look up a template element during the interpretive pass. Never registers;
  // the element must exist from the pre-pass. Returns element_id or null.
  function lookup({tag, attrs = {}, text, evidence}) {
    if (!kindFor(tag, attrs)) return null;
    const origin = evidence?.path || '';
    const ordinal = count(lookupOrdinals, origin, String(tag).toLowerCase());
    const {identity} = identityFor(attrs, text, String(tag).toLowerCase(), ordinal);
    return byIdentity.get(origin + '\u0000' + identity)?.element_id || null;
  }

  // Resolve an element by identity string ('#id' or '[name="..."]') within one
  // file. Used by imperative event bindings whose target is a template element.
  // Cross-file twins are NOT resolved here: the analyzer registers the
  // script-side element and the UI graph merges twins (template wins, with an
  // auditable alias) — resolving here would erase that trace.
  function resolve(origin, identity) {
    return byIdentity.get((origin || '') + '\u0000' + identity)?.element_id || null;
  }

  return {register, lookup, resolve, list: () => elements, byId};
}
