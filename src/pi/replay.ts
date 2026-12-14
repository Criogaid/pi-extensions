import type { EntryRenderer, ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { ReportTool } from "./report-schema.ts";

export const CARD_TYPE = "hashline-then-run";
const TOOLS = { read: true, grep: true, edit: true, replace: true, write: true } satisfies Record<
  ReportTool,
  true
>;

/** An entry without a component is dropped permanently during Pi's history replay. */
export function deferComponent(create: () => Component | undefined): Component {
  let component: Component | undefined;
  const ready = () => (component ??= create());
  return {
    render: (width) => ready()?.render(width) ?? [],
    invalidate: () => component?.invalidate(),
    handleMouse: (event) => ready()?.handleMouse?.(event),
  };
}

/** Pi rebuilds history on reload before session_start supplies the trust decision. */
export function prepareReplay(pi: ExtensionAPI) {
  let pending: (() => void)[] | undefined = [];
  let renderEntry: EntryRenderer | undefined;
  pi.registerEntryRenderer(CARD_TYPE, (...args) => {
    if (!pending) return renderEntry?.(...args);
    return deferComponent(() => renderEntry?.(...args));
  });

  pi.registerToolRenderer((name, next) => {
    if (!pending || !Object.hasOwn(TOOLS, name)) return next();
    // ToolExecutionComponent keeps this object. Resolve the final renderers after registration.
    let refresh: (() => void) | undefined;
    const placeholder: Component = { render: () => [], invalidate: () => undefined };
    const renderers: ToolRenderers = {
      renderCall(_args, _theme, ctx) {
        refresh = ctx.invalidate;
        return placeholder;
      },
      renderResult: () => placeholder,
    };
    pending.push(() => {
      const { renderShell, renderCall, renderResult } = next() ?? {};
      renderers.renderShell = renderShell;
      // Only a component created by the final renderer can be reused by that renderer.
      const context = <T extends { lastComponent?: Component }>(ctx: T) =>
        ctx.lastComponent === placeholder ? { ...ctx, lastComponent: undefined } : ctx;
      renderers.renderCall =
        renderCall && ((args, theme, ctx) => renderCall(args, theme, context(ctx)));
      renderers.renderResult =
        renderResult &&
        ((result, options, theme, ctx) => renderResult(result, options, theme, context(ctx)));
      refresh?.();
    });
    return renderers;
  });

  return (render: EntryRenderer | undefined) => {
    renderEntry = render;
    const cards = pending;
    pending = undefined;
    for (const update of cards ?? []) update();
  };
}
