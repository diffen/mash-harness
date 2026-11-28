// Shared Markdown anchor renderer used by `Md` in `ui.tsx` and tested directly
// in `tests/links.test.ts`. No Zustand or Tauri imports so Node tests can invoke
// the exact production link component and its mouse/keyboard handlers.

import React from "react";
import { classifyMarkdownLink, footnoteTargetId, linkTooltip, type LocalFileLink } from "./links.ts";
import type { FileLinkHandler } from "./types.ts";

export interface MarkdownAnchorOptions {
  workspace?: string;
  home?: string | null;
  handler: FileLinkHandler;
  desktop: boolean;
  isMac: boolean;
  onExternal(url: string): void;
  onLocal(link: LocalFileLink): void;
  onFootnote(targetId: string): void;
}

export interface MarkdownAnchorProps {
  href?: string;
  id?: string;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "data-footnote-ref"?: unknown;
  "data-footnote-backref"?: unknown;
  children?: React.ReactNode;
}

function interactiveHandlers(activate: () => void) {
  return {
    onClick: (e: { preventDefault(): void }) => {
      e.preventDefault();
      activate();
    },
    onMouseDown: (e: { button: number; preventDefault(): void }) => {
      if (e.button === 1) e.preventDefault();
    },
    onAuxClick: (e: { button: number; preventDefault(): void }) => {
      if (e.button === 1) {
        e.preventDefault();
        activate();
      }
    },
    onKeyDown: (e: { key: string; preventDefault(): void }) => {
      if (e.key === "Enter") {
        e.preventDefault();
        activate();
      }
    },
  };
}

export function createMarkdownAnchor(options: MarkdownAnchorOptions) {
  return function MarkdownAnchor(props: MarkdownAnchorProps) {
    const { href, id, className, children } = props;
    const ariaLabel = props["aria-label"];
    const ariaDescribedBy = props["aria-describedby"];
    const footnoteRef = props["data-footnote-ref"];
    const footnoteBackref = props["data-footnote-backref"];

    const footnoteId = footnoteTargetId(href, {
      "data-footnote-ref": footnoteRef,
      "data-footnote-backref": footnoteBackref,
    });
    if (footnoteId) {
      return React.createElement(
        "a",
        {
          role: "link",
          tabIndex: 0,
          id,
          className,
          "aria-label": ariaLabel,
          "aria-describedby": ariaDescribedBy,
          ...(footnoteRef !== undefined ? { "data-footnote-ref": footnoteRef } : {}),
          ...(footnoteBackref !== undefined ? { "data-footnote-backref": footnoteBackref } : {}),
          ...interactiveHandlers(() => options.onFootnote(footnoteId)),
        },
        children,
      );
    }

    const classified = classifyMarkdownLink(href, { workspace: options.workspace, home: options.home });
    const title = linkTooltip(classified, options.handler, options.desktop, options.isMac);
    if (classified.kind === "unsupported") {
      return React.createElement("span", { className: "mash-link-disabled", title }, children);
    }
    if (classified.kind === "external" && !options.desktop) {
      return React.createElement(
        "a",
        { href: classified.url, target: "_blank", rel: "noopener noreferrer", title },
        children,
      );
    }
    return React.createElement(
      "a",
      {
        role: "link",
        tabIndex: 0,
        title,
        ...interactiveHandlers(() => {
          if (classified.kind === "external") options.onExternal(classified.url);
          else options.onLocal(classified);
        }),
      },
      children,
    );
  };
}
