---
name: i18n-inspect
description: "Explore web app flows for missing translations and localized layout defects (国际化走查、漏翻、排版巡检). Collect screenshots, report findings or export an existing inspection to Markdown or HTML. Skip ordinary browsing, form completion and code fixes."
---

Inspect the requested UI for missing translations and layout defects caused by localization. For a follow-up export, reuse verified findings and published images unless new evidence is requested. Collect live evidence only through browser__ tools. Never use shell, source files, scripts, application APIs, network logs or guessed URLs for inspection.

## Scope

- Follow the browser plugin's opening and sign-in instructions before inspecting the requested module. Stay signed out for login audits. Follow visible links, tabs and panels. Compare the current locale with the requested target, or Chinese and English for an unspecified bilingual check.
- For a quick check cover the requested screens and primary paths, verify likely issues and report gaps. Skip exhaustive variants and mutation tests. For a narrow request finish as soon as the requested evidence is collected.
- For a full audit track pending, checked and blocked actions by role, data, locale, viewport, tab, panel, row and form state. Ignore timestamps and transient refs. Explore newly revealed actions, hover, focus, overflow, scrolling, virtual lists, pagination, dialogs, menus, filters, drag and keyboard exits. Check harmless valid, empty, invalid and long inputs, loading, validation, success and recovery. Return through the UI or clean fixtures. Continue until all reachable in-scope actions are checked or blocked, with no fixed click or depth limit.

## Authority

- Stay within reversible UI states unless explicitly authorized. A temporary browser or test site still reaches real data. Use ask_user if a required change such as an auto-save or persisted locale switch needs consent. Record blockers and continue independent checks. Never capture secrets, private inputs or populated login forms.
- Only exercise business changes on authorized disposable data in a resettable environment. Verify the workspace, target and effect first. Test applicable save, submit, publish, install, enable, disable, update and removal flows, cancel and confirm separately. Verify results and restore data where supported. Use substitutes for external delivery, payments and public effects.
- For native dialogs in a temporary browser, check tools.browser__dialog_status() before any other page action. Only for a matching confirm with verified message, target and authority use tools.browser__respond_dialog({message:expectedMessage,accept:false}) to cancel or accept:true for the authorized outcome. Never echo unknown text into acceptance. Verify the effect. Use visible buttons for HTML dialogs. Leave personal Chrome native dialogs to the user.

## Inspect the accessible UI

- Group checks by locale. After verifying access, a workflow can follow a known menu path using exact observed labels. For variable labels, filter fresh `tools.browser__inspect_view()` elements and require a unique match. Stop at the next decision or required screenshot.

```js
for (const [role, name] of [["button", "Settings"], ["button", "Language settings English"], ["radio", "日本語"]]) {
  await tools.browser__click(await tools.browser__locate({ role, name }));
}
const v = await tools.browser__inspect_view({ waitForLang: "ja" });
return { lang: v.lang, headings: v.elements.filter((e) => e.role === "heading") };
```

- Wait for a known condition. Only use waitForLang when html.lang tracks the locale. Verify the selected language and visible labels too. A closed menu or absent spinner cannot prove success. If switching fails, report the limitation. Check openedTabs and tools.browser__tab_list() for tab changes. After errors recover with browser__snapshot and continue only unfinished work. Never retry an uncertain submission.
- tools.browser__inspect_view() returns lang, static text in snapshot and fresh elements with selector, role and name. In small panels use measure:true at verification for boxes and layout CSS in one pass. On dense pages scope to a verified region or filter locally and use tools.browser__read_elements({selectors,fields:["box","styles","text"]}) on relevant targets. Return just evidence and any controls still needing a decision. Never guess selectors, bypass disabled controls or loop over stale refs.

- For a native dropdown in an authorized language preview, inspect the panel before selecting. Adapt the target and language to the live request.

```js
await tools.browser__click({ selector: "@e12" });
const before = await tools.browser__inspect_view();
const fields = before.elements.filter((e) => e.role === "combobox");
const target = fields.filter((e) => ["Language", "语言"].includes(e.name));
if (target.length !== 1) return { lang: before.lang, fields };
await tools.browser__select({ selector: target[0].selector, by: "label", values: ["English"] });
const after = await tools.browser__inspect_view({ waitForLang: "en", measure: true });
return { lang: after.lang, text: after.snapshot, buttons: after.elements.filter((e) => e.role === "button") };
```

## Evidence

- Compare equivalent content, role, data and viewport. In temporary browsers use tools.browser__set_viewport({width:390,height:844}) for applicable responsive tests. Keep personal Chrome intact. Vary one factor at a time. Record unavailable sizes.
- The same URL and selected language can produce different labels after an interaction. If observations conflict, preserve both. Record the initial path, intervening steps (including notifications), and the labels on reopening the same control. For a verified single HTML dialog, use this example at each visit.

```js
const dialog = await tools.browser__inspect_view({ selector: "[role=dialog]" });
return {
  documentLang: dialog.lang,
  text: dialog.snapshot,
  buttons: dialog.elements.filter((e) => e.role === "button").map((e) => e.name),
};
```

- Capture the changed state first. When safe, compare a fresh visit with the shortest reproducible path. Preserve drafts and never repeat a mutation for evidence. If the trigger is uncertain, report the observed sequence and uncertainty. Scope the finding to the state where it occurred. A sandbox can differ from personal Chrome in browser language, time zone and saved state. Only attribute differences to factors verified in a controlled comparison.
- Follow explicit capture requirements. Before leaving each view needing evidence call browser__screenshot separately with review:true and format:"png". For quick checks prioritize findings and pixel-only content. Omit selector for the viewport. Use a verified selector for detail. Track captures by view, locale and size. Never hunt for files or recapture unchanged views. Review pixels including canvas, badges and icons. Mark pixel-only checks unverified when the image is unavailable.
- Check headings, menus, placeholders, empty states, accessibility labels, transient messages, raw keys and fallback text. Exclude names, user content and intentionally bilingual copy. Verify clipping, unexpected ellipsis, wrapping, overlap, alignment, scroll and direction with pixels or measurements. Do not infer a defect from a CSS rule, width or full accessible name alone. Missing measurements are unknown.

## Report

Default to Chinese. Before writing findings, call `read_skill_file` with this loaded skill’s exact name and `path: "references/findings.md"`. Follow its P0–P2 format. Use file links in chat.

For requested files, read the corresponding guide with `read_skill_file` before writing. Load only the requested formats.

- Markdown files or replies saved as Markdown — `references/markdown.md`
- HTML reports — `references/html.md`

Publish the requested report and link it in chat. Do not file tickets, change application code or claim a fix was applied.
