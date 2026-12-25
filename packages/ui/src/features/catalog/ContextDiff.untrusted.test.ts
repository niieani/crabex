import { preloadFile, preloadMultiFileDiff } from "@pierre/diffs/ssr";
import { expect, it } from "vite-plus/test";

const HOSTILE = `<img src=x onerror="alert(1)"> <script>alert(1)</script> [link](javascript:alert(1))`;

/** The viewer builds HTML from captured text, which can come from remote Shared Login clients. */
it.each(["part.md", "part.json", "part.txt"])("escapes markup in captured %s", async (name) => {
  const options = { theme: "pierre-dark", disableFileHeader: true } as const;
  const file = await preloadFile({ file: { name, contents: HOSTILE }, options });
  const diff = await preloadMultiFileDiff({
    oldFile: { name, contents: "before" },
    newFile: { name, contents: HOSTILE },
    options,
  });
  for (const html of [file.prerenderedHTML, diff.prerenderedHTML]) {
    expect(html).toContain("onerror");
    expect(html).not.toMatch(/<(img|script|a)\b/i);
  }
});
