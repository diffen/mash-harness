import type { RootContent } from "hast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";

// Use the desktop Markdown grammar. Keep literal HTML visible as text.
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkRehype, {
    handlers: { html: (_, node) => ({ type: "text", value: node.value }) },
  });
const tags = new Set(
  "p br hr h1 h2 h3 h4 h5 h6 strong em del blockquote pre code ul ol li table thead tbody tr th td sup section".split(
    " ",
  ),
);

function webLink(href: unknown) {
  if (typeof href !== "string" || !/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

// Build a new DOM tree. Never copy arbitrary attributes, images, form fields
// or IDs from the document into the phone page.
export function render(text: string, doc: Document): HTMLElement | null {
  if (!text || text.length > 512 * 1024) return null;
  try {
    const tree = parser.parse(text);
    // The table converter fills missing cells. Bound this expansion before conversion.
    let cells = 0;
    const checkTables = (node: typeof tree | (typeof tree.children)[number]) => {
      if (node.type === "table") {
        cells += node.children.length * (node.align?.length || 0);
        if (cells > 4096) throw Error();
      }
      if ("children" in node) node.children.forEach(checkTables);
    };
    checkTables(tree);

    let remaining = 16000;
    function append(parent: HTMLElement, node: RootContent) {
      if (--remaining < 0) throw Error();
      if (node.type === "text") return parent.append(node.value);
      if (node.type !== "element") return;
      const { tagName: tag, properties: props } = node;
      if (tag === "img") return parent.append(String(props.alt || "[Image]"));
      if (tag === "input") return parent.append(props.checked ? "☑" : "☐");
      let child = parent;
      if (tag === "a") {
        const href = webLink(props.href);
        if (href) {
          child = doc.createElement("a");
          child.setAttribute("href", href);
          child.setAttribute("target", "_blank");
          child.setAttribute("rel", "noopener noreferrer");
        }
      } else if (tags.has(tag)) {
        child = doc.createElement(tag);
        if (tag === "li" && Array.isArray(props.className) && props.className.includes("task-list-item"))
          child.className = "checklist";
        if (tag === "ol" && typeof props.start === "number") child.setAttribute("start", String(props.start));
        if ((tag === "td" || tag === "th") && (props.align === "center" || props.align === "right"))
          child.className = props.align;
      }
      if (child !== parent) parent.append(child);
      for (const part of node.children) append(child, part);
    }
    const body = doc.createElement("div");
    body.className = "markdown";
    for (const node of parser.runSync(tree).children) append(body, node);
    return body;
  } catch {
    // The caller always has the original text, including for very complex documents.
    return null;
  }
}
