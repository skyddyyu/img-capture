const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
export const SVG_MAX_BYTES = 64 * 1024;
export const SVG_SCAN_BUDGET = 512 * 1024;
const SVG_MAX_NODES = 750;

const tags = new Set(
  'svg g defs symbol use path rect circle ellipse line polyline polygon text tspan textPath title desc linearGradient radialGradient stop clipPath mask marker pattern'.split(
    ' ',
  ),
);
const ignoredTags = new Set(['style', 'script', 'metadata']);
const attributes =
  'id viewBox preserveAspectRatio width height x y z x1 x2 y1 y2 cx cy r rx ry fx fy fr d points pathLength dx dy rotate textLength lengthAdjust startOffset method spacing gradientUnits gradientTransform spreadMethod offset clipPathUnits maskUnits maskContentUnits markerWidth markerHeight markerUnits refX refY orient patternUnits patternContentUnits patternTransform'.split(
    ' ',
  );
const referenceTags = new Set(['use', 'textPath', 'linearGradient', 'radialGradient', 'pattern']);
const inheritedStyles =
  'color fill fill-opacity fill-rule stroke stroke-opacity stroke-width stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit clip-rule visibility paint-order marker-start marker-mid marker-end font-family font-size font-style font-weight letter-spacing text-anchor dominant-baseline white-space'.split(
    ' ',
  );
const ownStyles: Record<string, string> = {
  display: 'inline',
  opacity: '1',
  'clip-path': 'none',
  filter: 'none',
  'mask-image': 'none',
  'vector-effect': 'none',
  'stop-color': 'rgb(0, 0, 0)',
  'stop-opacity': '1',
};
const geometry: Record<string, string> = {
  svg: 'x y width height',
  use: 'x y width height',
  rect: 'x y width height rx ry',
  circle: 'cx cy r',
  ellipse: 'cx cy rx ry',
  path: 'd',
};
const referencePattern = /^#[-\w.:]+$/;

export function svgTarget(element: Element): SVGSVGElement | null {
  let svg = element.closest('svg');
  while (svg?.parentElement?.closest('svg')) svg = svg.parentElement.closest('svg');
  return svg?.namespaceURI === SVG_NS ? (svg as SVGSVGElement) : null;
}

export function isSvgCandidate(
  element: Element,
  explicit: boolean,
  style?: CSSStyleDeclaration,
  bounds?: DOMRect,
): element is SVGSVGElement {
  if (element.localName !== 'svg' || element.namespaceURI !== SVG_NS) return false;
  if (!explicit && element.parentElement?.closest('svg')) return false;
  const rect = bounds ?? element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const visual = style ?? element.ownerDocument.defaultView!.getComputedStyle(element);
  if (visual.visibility !== 'visible' || visual.opacity === '0') return false;
  return (
    explicit ||
    (Math.max(rect.width, rect.height) > 32 &&
      !element.closest('button, [role="button"], [role^="menuitem"], [aria-hidden="true"]'))
  );
}

/** Export a static SVG tree. Only allow fragment references to IDs within the exported tree. */
export function exportInlineSvg(
  svg: SVGSVGElement,
  style: CSSStyleDeclaration,
  rect: DOMRect,
  byteLimit: number,
) {
  const doc = svg.ownerDocument;
  const win = doc.defaultView!;
  const standalone = doc.implementation.createDocument(SVG_NS, null);
  const root = standalone.createElementNS(SVG_NS, 'svg');
  standalone.appendChild(root);
  const ids = new Set<string>();
  const references = new Set<string>();
  const documentUrl = new URL(doc.URL);
  documentUrl.hash = '';
  let nodeCount = 0;
  let contentLength = 0;

  function localReference(value: string) {
    let hash = value;
    if (!value.startsWith('#')) {
      try {
        const url = new URL(value, svg.baseURI);
        hash = url.hash;
        url.hash = '';
        if (url.href !== documentUrl.href) return;
      } catch {
        return;
      }
    }
    if (!referencePattern.test(hash)) return;
    references.add(hash.slice(1));
    return hash;
  }

  function setStyle(output: SVGElement, name: string, value: string) {
    if (/url\s*\(/i.test(value)) {
      const match = /^url\("([^"]+)"\)(?: (.+))?$/.exec(value);
      const hash = match && localReference(match[1]!);
      if (!hash || (match[2] && !/^(fill|stroke)$/.test(name))) return false;
      const fallback = match[2] ? ' ' + match[2] : '';
      value = 'url("' + hash + '")' + fallback;
    }
    if (/[\\<>{};]/.test(value) || value.length > byteLimit) return false;
    if (/url\s*\(/i.test(value.replace(/^url\("#[-\w.:]+"\)/, ''))) return false;
    contentLength += name.length + value.length;
    if (contentLength > byteLimit) return false;
    output.style.setProperty(name, value);
    return true;
  }

  function copy(
    input: Element,
    output: SVGElement,
    visual: CSSStyleDeclaration,
    parentStyle?: CSSStyleDeclaration,
  ): boolean {
    if (input.namespaceURI !== SVG_NS) return false;
    for (const name of attributes) {
      const value = input.getAttribute(name);
      if (value === null) continue;
      contentLength += name.length + value.length;
      if (contentLength > byteLimit) return false;
      output.setAttribute(name, value);
      if (name === 'id') {
        if (ids.has(value)) return false;
        ids.add(value);
      }
    }
    if (referenceTags.has(input.localName)) {
      const href = input.getAttribute('href') ?? input.getAttributeNS(XLINK_NS, 'href');
      if (href !== null) {
        const hash = localReference(href);
        if (!hash) return false;
        output.setAttribute('href', hash);
      }
    }
    for (const name of inheritedStyles) {
      const value = visual.getPropertyValue(name);
      const inherited = parentStyle?.getPropertyValue(name);
      if (
        value &&
        (value !== inherited || input.hasAttribute(name)) &&
        !setStyle(output, name, value)
      )
        return false;
    }
    for (const [name, initial] of Object.entries(ownStyles)) {
      const value = visual.getPropertyValue(name);
      if (value && value !== initial && !setStyle(output, name, value)) return false;
    }
    if (input !== svg) {
      const transform = visual.getPropertyValue('transform');
      if (transform && transform !== 'none') {
        for (const name of ['transform', 'transform-origin', 'transform-box']) {
          if (!setStyle(output, name, visual.getPropertyValue(name))) return false;
        }
      }
      for (const name of geometry[input.localName]?.split(' ') ?? []) {
        const value = visual.getPropertyValue(name);
        if (value && !setStyle(output, name, value)) return false;
      }
    }
    for (const child of input.childNodes) {
      if (++nodeCount > SVG_MAX_NODES) return false;
      if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
        if (!/^(text|tspan|textPath|title|desc)$/.test(input.localName)) continue;
        const value = child.textContent ?? '';
        contentLength += value.length;
        if (contentLength > byteLimit) return false;
        output.appendChild(standalone.createTextNode(value));
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const element = child as Element;
        if (element.namespaceURI === SVG_NS && ignoredTags.has(element.localName)) continue;
        if (!tags.has(element.localName)) return false;
        const clone = standalone.createElementNS(SVG_NS, element.localName);
        if (!copy(element, clone, win.getComputedStyle(element), visual)) return false;
        output.appendChild(clone);
      }
    }
    return true;
  }

  if (byteLimit <= 0 || !copy(svg, root, style) || [...references].some((id) => !ids.has(id)))
    return;
  const size = (value: string, fallback: number) =>
    Math.max(
      1,
      Math.round(/^[\d.]+px$/.test(value) && parseFloat(value) > 0 ? parseFloat(value) : fallback),
    );
  const width = size(style.width, rect.width);
  const height = size(style.height, rect.height);
  root.setAttribute('width', String(width));
  root.setAttribute('height', String(height));
  const markup = new XMLSerializer().serializeToString(standalone);
  const utf8 = new TextEncoder().encode(markup);
  if (utf8.length > byteLimit || new TextDecoder().decode(utf8) !== markup) return;
  const parsed = new DOMParser().parseFromString(markup, 'image/svg+xml');
  if (parsed.documentElement.namespaceURI !== SVG_NS || parsed.querySelector('parsererror')) return;
  return { markup, bytes: utf8.length, width, height };
}

export function svgName(label: string, index: number) {
  const stem = label
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
    .replace(/\.svg$/i, '')
    .trim();
  return stem ? stem.slice(0, 80) + '.svg' : 'inline-svg-' + index + '.svg';
}
