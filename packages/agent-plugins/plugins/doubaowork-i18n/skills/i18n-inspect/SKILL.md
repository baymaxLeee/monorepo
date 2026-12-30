---
name: i18n-inspect
description: "Inspect Doubao Work for translation and layout defects (豆包工作国际化走查、循环巡检、漏翻、布局适配), from a single finding to a full audit. Export Markdown, HTML or an authorized Feishu screenshot report. Skip ordinary browsing, form completion and code fixes."
---

Inspect the requested Doubao Work UI for missing translations and layout defects caused by localization. For a follow-up export, reuse verified findings and published images unless new evidence is requested. For a live check load_plugin({"id":"browser@builtin"}) first unless already active. Wait for its receipt and follow its instructions. Collect live evidence only through browser__ tools. If unavailable, report the gap. Exporting existing evidence requires no browser. Never use shell, source files, scripts, application APIs, network logs or guessed URLs for inspection.

## Follow the user's scope and stopping conditions

- For “stop at the first issue”, check each observation against the user's criteria before any other action. A clear defect in the current view is sufficient. For example, the first untranslated UI label counts even in a tooltip unless the user specified a severity limit. An unrelated error or a suspicion alone does not establish a localization defect.
- Once the user's stop condition is met, go directly to the requested output. If the user requested a screenshot at that point, reuse a matching capture or take one safe screenshot of the current view as the last browser action. Skip further comparisons, snapshots, closing dialogs, restoring settings and retries. If the user stops browser use, make no browser calls at all. Disclose any changes left in place.
- If the user cancels everything, stop without exporting or publishing.

## Explore like a real user

For a quick check, focus on the requested path. For general or recurring audits, default to one full pass within the requested modules, accounts, locales, viewports and budget. Start with the user app, then the admin app when in scope. For login audits stay signed out. Compare the requested locales, or Chinese and English for an unspecified bilingual check.

### Full walk-through

- Keep a queue keyed by role, locale, viewport, page, data state, control and action. Seed it from the UI and known gaps. On each page scroll through all sections, reveal collapsed areas and inspect cards, rows, icons, links and menus. Try click, **hover**, focus, keyboard, scroll, drag and other supported interactions separately. Look for controls visible only on hover, overflow menus, nested popovers and disabled controls that can be enabled through normal use.
- After each action, verify the result and refresh the snapshot. Add newly revealed states and actions to the queue before returning to the previous view. Check empty, loading, validation, error and recovery states, safe form inputs, pagination and virtual lists. Compare distinct cases, e.g. open the delete dialog for both enabled and paused test tasks, record the buttons and cancel. Do not pause or delete real tasks to manufacture a comparison.
- Cover every distinct in-scope interaction until a user limit or stopping condition is reached. Skip equivalent states (ignore timestamps, generated IDs and transient refs). Report blocked and unvisited work separately. Do not treat seeing a page as verifying all its controls. Do not create a scheduler or sleep between runs.

### Exercise real conversations

When the audit includes chat interactions in the designated Doubao Work inspection account, starting new conversations, sending benign test prompts and spending normal inference tokens are in scope unless the user limits them. Respect all runtime approvals.

1. Start a fresh chat through the UI. Send a harmless prompt in the selected language, e.g. “用三句话介绍春天” or “Describe spring in three sentences.” Check sending, streaming, completion and the final message layout.
2. Hover the user and assistant messages. Try available controls such as copy, expand, edit and regenerate. Send a follow-up, open history, switch away and return. Exercise stop and retry on a separate test response when available. Check the newly revealed menus and dialogs in each locale.
3. Use additional requests when they cover a new state. Never loop on generated answers, retry an uncertain send, buy credits, share externally or contact other people. If quota or authorization blocks a path, record it and continue independent checks.

## Authority

- Use the assigned inspection account only for the requested task. When switching languages, remember the original locale. For other persisted changes, use authorized disposable data in a resettable environment. Verify the workspace and effect first. Test save, submit, install, enable, disable, update and removal flows only as authorized. Restore persistent changes, including the locale, only while browser work remains in scope. Use substitutes for payments and public effects.
- A temporary browser still reaches real data. Use ask_user for a necessary change outside the grant, such as changing a personal account’s saved preference. Never capture secrets, private inputs or populated login forms. Follow browser sign-in rules.
- For native dialogs in a temporary browser, check tools.browser__dialog_status() before any other page action. Only for a matching confirm with verified message, target and authority use tools.browser__respond_dialog({message:expectedMessage,accept:false}) to cancel or accept:true for the authorized outcome. Never echo unknown text into acceptance. Verify the effect. Use visible buttons for HTML dialogs. Leave personal Chrome native dialogs to the user.

## Inspect the accessible UI

- Group checks by locale. Use `workflow` for predictable authorized steps after checking access. End each batch wherever a result could satisfy the user's stopping condition. Keep screenshots and report publication as separate top-level calls. The example below assumes an observed English menu and a requested switch to Japanese. Substitute the current labels and target language. Each `locate` reads a fresh snapshot and verifies that the preceding click revealed the next unique control. For variable labels, filter fresh `tools.browser__inspect_view()` elements and require a unique match. Stop at the next decision or required screenshot.

```js
const target = {label:"日本語", lang:"ja"};
for (const [role, name] of [["button", "Settings"], ["button", "Language settings English"], ["radio", target.label]]) {
  await tools.browser__click(await tools.browser__locate({ role, name }));
}
await tools.browser__wait_for_selector({selector: `html[lang|="${target.lang}" i]`, state: "attached"});
const {value: lang} = await tools.browser__get_attr({selector:"html", name:"lang"});
const v = await tools.browser__inspect_view();
return { lang, headings: v.elements.filter((e) => e.role === "heading") };
```

- Wait for a known condition. Use the HTML language selector only when html.lang tracks the locale. Match the language or a hyphenated subtag, ignoring case. Otherwise wait for a verified visible label. Verify the selected language and visible labels too. A closed menu or absent spinner cannot prove success. If switching fails, report the limitation. Check openedTabs and tools.browser__tab_list() for tab changes. After errors, use browser__snapshot only if the affected step is still requested and inspection is still active. Never retry an uncertain submission.
- tools.browser__inspect_view() returns static text in snapshot and fresh elements with selector, role and name. If an important layout defect needs verification, use measure:true in a small panel to get boxes and layout CSS in one pass. On dense pages scope to a verified region or filter locally and use tools.browser__read_elements({selectors,fields:["box","styles","text"]}) on relevant targets. Return just evidence and any controls still needing a decision. Never guess selectors, bypass disabled controls or loop over stale refs.

- For a native dropdown in an authorized language preview, inspect the panel before selecting. Adapt the target and language to the live request.

```js
await tools.browser__click({ selector: "@e12" });
const before = await tools.browser__inspect_view();
const fields = before.elements.filter((e) => e.role === "combobox");
const target = fields.filter((e) => ["Language", "语言"].includes(e.name));
if (target.length !== 1) return { fields };
await tools.browser__select({ selector: target[0].selector, by: "label", values: ["English"] });
await tools.browser__wait_for_selector({selector: 'html[lang|="en" i]', state: "attached"});
const {value: lang} = await tools.browser__get_attr({selector:"html", name:"lang"});
const after = await tools.browser__inspect_view({ measure: true });
return { lang, text: after.snapshot, buttons: after.elements.filter((e) => e.role === "button") };
```

## Choose findings before capturing evidence

Use the user's criteria for both inspection and export. The following filter is for general audits without custom criteria.

- **P0** — A core flow cannot be completed or a mistranslated action risks an irreversible mistake. Example: the localized confirmation button moves off screen with no way to reach it.
- **P1** — A missing translation or broken layout hides critical information, makes an important action ambiguous or forces a workaround. Examples include an untranslated deletion warning and overlapping dialog actions.
- Cosmetic wrapping, ordinary ellipses, spacing and untranslated `aria-label` or tooltip text alone fall below P0/P1. Truncation qualifies only when it hides a critical distinction or blocks a task.
- For P0/P1 reports, omit minor items from counts, screenshots, watchlists and follow-up exports. If nothing qualifies, state “本轮未发现 P0 / P1 问题” and summarize coverage and blockers.

## Collect evidence while inspection is active

- Compare equivalent content, role, data and viewport. In temporary browsers use tools.browser__set_viewport({width:390,height:844}) for applicable responsive tests. Keep personal Chrome intact. Vary one factor at a time. Record unavailable sizes.
- The same URL and selected language can produce different labels after an interaction. If observations conflict, preserve both. Record the initial path, intervening steps (including notifications), and the labels on reopening the same control. For a verified single HTML dialog, use this example at each visit.

```js
const {value: documentLang} = await tools.browser__get_attr({selector:"html", name:"lang"});
const dialog = await tools.browser__inspect_view({ selector: "[role=dialog]" });
return {
  documentLang,
  text: dialog.snapshot,
  buttons: dialog.elements.filter((e) => e.role === "button").map((e) => e.name),
};
```

- Capture the changed state first. Compare a fresh visit only if safe and still in scope. Preserve drafts and never repeat a mutation for evidence. If the trigger is uncertain, report the observed sequence and uncertainty. Scope the finding to the state where it occurred. A sandbox can differ from personal Chrome in browser language, time zone and saved state. Only attribute differences to factors verified in a controlled comparison.
- Follow explicit capture requirements. Before leaving each view needing evidence call browser__screenshot separately with review:true and format:"png". Prioritize affected controls and the comparison needed to prove impact. Omit selector for the viewport. Use a verified selector for detail. Track captures by view, locale and size. Never hunt for files or recapture unchanged views. Review pixels including canvas, badges and icons. Mark pixel-only checks unverified when the image is unavailable.
- Prioritize visible actions, warnings, key fields, validation, error recovery and core dialogs. Exclude personal names, user content and intentionally bilingual copy. Compare the same state across locales or viewports. Verify obstruction, inaccessible actions or missing information using screenshots, measurements or observed behavior. A CSS rule, width or accessible name alone cannot establish a defect.

## Report

Use only existing evidence for the requested deliverables. A published screenshot with a workspace_path is already captured. Do not reopen the browser or retake screenshots for report checks. Note any missing evidence.

Default to Chinese. For a brief reply, give the observed issue, impact and available evidence. Use file links in chat. For a full report, read `references/findings.md` with `read_skill_file` using this skill's exact name. Summarize checked, blocked and unvisited interactions by surface, state and locale. Note which conversation steps actually ran. Compare the same state with the last authorized run and mark new, still present, verified fixed or not retested.

Produce only the requested formats. Scheduled reports default to Markdown and HTML. Read the applicable guides with `read_skill_file` before writing files. For a requested Feishu sync, check the report and available screenshots, then use `lark-cli` through `bash` as described in the Feishu guide. Keep CLI use separate from live inspection.

- Markdown files or replies saved as Markdown — `references/markdown.md`
- HTML reports — `references/html.md`
- Authorized Feishu sync (including a follow-up export) — `references/feishu.md` and `references/markdown.md`

### 同步飞书日报

每次同步都在[豆包工作国际化巡检日报](https://bytedance.larkoffice.com/wiki/IZoQwZYnbi3rFAknvEMcW09JnCb)下新建一份子文档。把截图放在对应问题下方，核对成功后返回文档链接和截图数量。

用巡检日期和环境名定位报告。按同步时的北京时间生成标题，例如 `豆包工作国际化巡检日报-2026-12-26 14:00:00`。补传时复用已有报告和截图，正文保留原巡检日期和环境名。

Do not file tickets, change application code or claim a fix was applied.
