/**
 * Scripts that run inside a page (through Runtime.callFunctionOn), kept apart
 * from the code that calls them. Each is a self-contained function source: it
 * must not close over anything, because it is serialized and run in the page.
 */

/**
 * Facts about an element: what Design Mode shows, what the agent reads, and
 * what the approval rules judge. Framework debug metadata (React fibers, Vue
 * components, Svelte dev locations) is read when the page's development build
 * exposes it; production builds simply have none.
 */
export const ELEMENT_FACTS = `function () {
  const el = this.nodeType === 1 ? this : this.parentElement
  if (!el) return null
  const cssEscape = (value) => (window.CSS && CSS.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, (c) => '\\\\' + c))
  const selectorOf = (node) => {
    const parts = []
    let current = node
    while (current && current.nodeType === 1 && parts.length < 8) {
      if (current.id && document.querySelectorAll('#' + cssEscape(current.id)).length === 1) {
        parts.unshift('#' + cssEscape(current.id))
        break
      }
      const testId = current.getAttribute('data-testid') || current.getAttribute('data-test-id') || current.getAttribute('data-test')
      if (testId) {
        const attr = current.hasAttribute('data-testid') ? 'data-testid' : current.hasAttribute('data-test-id') ? 'data-test-id' : 'data-test'
        const candidate = '[' + attr + '="' + testId.replace(/"/g, '\\\\"') + '"]'
        if (document.querySelectorAll(candidate).length === 1) {
          parts.unshift(candidate)
          break
        }
      }
      let part = current.localName
      const parent = current.parentElement
      if (parent) {
        const same = Array.from(parent.children).filter((child) => child.localName === current.localName)
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(current) + 1) + ')'
      }
      parts.unshift(part)
      current = parent
    }
    return parts.join(' > ')
  }
  const attributes = {}
  for (const attribute of Array.from(el.attributes).slice(0, 40)) {
    if (attribute.name === 'class' || attribute.name === 'style' || attribute.name === 'id') continue
    attributes[attribute.name] = attribute.value.slice(0, 300)
  }
  const style = getComputedStyle(el)
  const keys = ['display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'border', 'border-radius', 'gap', 'flex-direction', 'justify-content', 'align-items', 'grid-template-columns', 'z-index', 'opacity', 'overflow', 'box-shadow']
  const styles = {}
  for (const key of keys) styles[key] = style.getPropertyValue(key)
  const rect = el.getBoundingClientRect()
  const components = []
  const sources = []
  try {
    const fiberKey = Object.keys(el).find((key) => key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$'))
    let fiber = fiberKey ? el[fiberKey] : null
    let guard = 0
    while (fiber && guard++ < 60) {
      const type = fiber.type
      if (type && typeof type !== 'string') {
        const inner = type.render || type.type || type
        const name = type.displayName || inner.displayName || inner.name
        if (name && components.length < 12) components.push(name)
      }
      const source = fiber._debugSource
      if (source && source.fileName && sources.length < 6) sources.push({ file: source.fileName, line: source.lineNumber, column: source.columnNumber, via: 'react' })
      fiber = fiber.return
    }
  } catch (e) {}
  try {
    let instance = el.__vueParentComponent
    let guard = 0
    while (instance && guard++ < 40) {
      const type = instance.type || {}
      const name = type.__name || type.name
      if (name && components.length < 12) components.push(name)
      if (type.__file && sources.length < 6) sources.push({ file: type.__file, via: 'vue' })
      instance = instance.parent
    }
    if (!el.__vueParentComponent && el.__vue__) {
      let vm = el.__vue__
      while (vm && guard++ < 40) {
        const options = vm.$options || {}
        if (options.name && components.length < 12) components.push(options.name)
        if (options.__file && sources.length < 6) sources.push({ file: options.__file, via: 'vue' })
        vm = vm.$parent
      }
    }
  } catch (e) {}
  try {
    let node = el
    let guard = 0
    while (node && guard++ < 20) {
      const meta = node.__svelte_meta
      if (meta && meta.loc && meta.loc.file && sources.length < 6) sources.push({ file: meta.loc.file, line: meta.loc.line + 1, column: meta.loc.column, via: 'svelte' })
      node = node.parentElement
    }
  } catch (e) {}
  const tag = el.localName
  const type = (el.getAttribute('type') || '').toLowerCase()
  // A click lands on the innermost node (a <span> or <svg> inside a button): the control it activates is judged.
  const trigger = el.closest('button, input[type=submit], input[type=image], input[type=button], [role=button], a[href]')
  const triggerType = trigger ? (trigger.getAttribute('type') || '').toLowerCase() : ''
  // form= on the control, or the form around it.
  const form = (trigger && trigger.form) || el.form || el.closest('form')
  const submits = !!trigger && !!form && ((trigger.localName === 'button' && (triggerType === '' || triggerType === 'submit')) || (trigger.localName === 'input' && (triggerType === 'submit' || triggerType === 'image')))
  const labelledBy = (el.getAttribute('aria-labelledby') || '').split(/\\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((node) => node.innerText).join(' ')
  const fieldLabel = el.labels && el.labels.length > 0 ? Array.from(el.labels).map((node) => node.innerText).join(' ') : ''
  const control = tag === 'input' || tag === 'select' || tag === 'textarea'
  const ownLabel = (el.getAttribute('aria-label') || labelledBy || fieldLabel || el.getAttribute('alt') || el.getAttribute('title') || (control ? (tag === 'input' && (type === 'submit' || type === 'button') ? el.value : '') || el.getAttribute('placeholder') : '') || (control ? '' : el.innerText || el.textContent) || '').trim()
  const triggerLabel = trigger && trigger !== el ? (trigger.getAttribute('aria-label') || trigger.getAttribute('title') || (trigger.localName === 'input' ? trigger.value : trigger.innerText) || '').trim() : ''
  const label = triggerLabel || ownLabel
  return {
    selector: selectorOf(el),
    tag,
    id: el.id || undefined,
    classes: Array.from(el.classList).slice(0, 30),
    attributes,
    role: el.getAttribute('role') || undefined,
    name: el.getAttribute('name') || undefined,
    text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200),
    box: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    styles,
    components,
    source: sources,
    facts: {
      tag,
      type: type || undefined,
      role: el.getAttribute('role') || undefined,
      label: label.replace(/\\s+/g, ' ').slice(0, 200),
      name: el.getAttribute('name') || undefined,
      id: el.id || undefined,
      autocomplete: el.getAttribute('autocomplete') || undefined,
      inForm: !!form,
      formAction: form ? form.action : undefined,
      formMethod: form ? (form.getAttribute('method') || 'get') : undefined,
      submits,
      href: el.closest('a') ? el.closest('a').href : undefined,
      editable: el.isContentEditable === true
    }
  }
}`

/** Selects the current value of a field so typing replaces it. */
export const SELECT_CONTENT = `function () {
  this.focus()
  if (this.isContentEditable) {
    const range = document.createRange()
    range.selectNodeContents(this)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    return true
  }
  if (typeof this.select === 'function') {
    this.select()
    return true
  }
  return false
}`

/** Chooses options of a <select> by value or by visible label; returns what was chosen. */
export const SELECT_OPTIONS = `function (values) {
  if (this.localName !== 'select') throw new Error('The element is a <' + this.localName + '>, not a <select>.')
  const wanted = values.map(String)
  const options = Array.from(this.options)
  const matches = options.filter((option) => wanted.includes(option.value) || wanted.includes(option.label) || wanted.includes(option.textContent.trim()))
  if (matches.length === 0) throw new Error('No option matches ' + JSON.stringify(wanted) + '. Options: ' + options.map((o) => JSON.stringify(o.label || o.value)).join(', '))
  // Unselecting the chosen option of a single select would make the browser choose the first one, so it is set directly.
  if (this.multiple) for (const option of options) option.selected = matches.includes(option)
  else this.selectedIndex = options.indexOf(matches[0])
  this.dispatchEvent(new Event('input', { bubbles: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return options.filter((option) => option.selected).map((option) => option.label || option.value)
}`

/** Whether another element (by object) is this one or inside it, or contains it. */
export const SAME_TARGET = `function (other) {
  return this === other || this.contains(other)
}`

/**
 * Whether the page is waiting for the person rather than the agent: a sign-in
 * form, or a bot check. Best effort: a small form with a password field is
 * judged a sign-in (a settings page with a change-password field has many
 * other controls), and known challenge widgets are judged a check. The agent
 * is told to stop and let the user finish either.
 */
export const PAUSE_FACTS = `function () {
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' }
  const captcha = document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha, [class*="turnstile"], [id*="captcha" i], [class*="captcha" i], #challenge-form, iframe[src*="/challenge"]') !== null
  let login = false
  const passwords = Array.from(document.querySelectorAll('input[type=password]')).filter(visible)
  if (passwords.length > 0) {
    const form = passwords[0].closest('form')
    const fields = form ? form.querySelectorAll('input, select, textarea').length : 0
    login = !form || fields <= 4
  }
  return { login, captcha }
}`

export const DESCRIBE_NODE = `function () {
  const el = this.nodeType === 1 ? this : this.parentElement
  if (!el) return 'a text node'
  return '<' + el.localName + (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + Array.from(el.classList).slice(0, 3).join('.') : '') + '>'
}`
