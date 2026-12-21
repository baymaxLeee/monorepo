import { createWorkflowManifest } from "@repo/runtime-core";

const webBatch = `const searches = await Promise.all([
  tools.web_search({ query: "first focused query", max_results: 5 }),
  tools.web_search({ query: "second focused query", max_results: 5 }),
]);
const urls = [...new Set(searches.flatMap(result =>
  result.results.map(item => item.url)
))].slice(0, 8);
const pages = await Promise.all(urls.map(url => tools.web_fetch({ url })));
return pages.flatMap(result =>
  result.type === "document"
    ? [{ url: result.finalUrl, title: result.title, excerpt: result.content.slice(0, 500) }]
    : []
);`;

export default createWorkflowManifest({ examples: [webBatch] });
