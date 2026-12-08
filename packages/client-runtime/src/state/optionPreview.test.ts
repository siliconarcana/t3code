import { describe, expect, it } from "vite-plus/test";

import { classifyOptionPreview } from "./optionPreview.ts";

const rows = (preview: string) => {
  const result = classifyOptionPreview(preview);
  if (result.kind !== "tree") throw new Error(`expected a tree, got ${result.kind}`);
  return result.nodes.map(({ name, note, directory, depth, childCount, rails }) => ({
    name,
    note,
    directory,
    depth,
    childCount,
    rails,
  }));
};

describe("classifyOptionPreview", () => {
  it("reads a drawn directory tree as nodes with notes and connector rails", () => {
    const preview = [
      "teeming/",
      "├── apps/          our deployables",
      "└── forks/",
      "    ├── README.md  what we fork",
      "    └── alloy/",
      "        └── vendor.sh",
    ].join("\n");

    expect(rows(preview)).toEqual([
      { name: "teeming", note: null, directory: true, depth: 0, childCount: 2, rails: [] },
      {
        name: "apps",
        note: "our deployables",
        directory: true,
        depth: 1,
        childCount: 0,
        rails: [true],
      },
      { name: "forks", note: null, directory: true, depth: 1, childCount: 2, rails: [false] },
      {
        name: "README.md",
        note: "what we fork",
        directory: false,
        depth: 2,
        childCount: 0,
        rails: [false, true],
      },
      {
        name: "alloy",
        note: null,
        directory: true,
        depth: 2,
        childCount: 1,
        rails: [false, false],
      },
      {
        name: "vendor.sh",
        note: null,
        directory: false,
        depth: 3,
        childCount: 0,
        rails: [false, false, false],
      },
    ]);
  });

  it("keeps an ancestor's rail running past a nested last child", () => {
    const preview = ["src/", "├── a/", "│   └── b.ts", "└── c.ts"].join("\n");

    expect(rows(preview).map((row) => row.rails)).toEqual([[], [true], [true, false], [false]]);
  });

  it("reads ASCII tree output and comment-style notes", () => {
    const preview = ["repo", "|-- docs/   # guides", "`-- src", "    `-- main.go // entry"].join(
      "\n",
    );

    expect(rows(preview)).toEqual([
      { name: "repo", note: null, directory: true, depth: 0, childCount: 2, rails: [] },
      { name: "docs", note: "guides", directory: true, depth: 1, childCount: 0, rails: [true] },
      { name: "src", note: null, directory: true, depth: 1, childCount: 1, rails: [false] },
      {
        name: "main.go",
        note: "entry",
        directory: false,
        depth: 2,
        childCount: 0,
        rails: [false, false],
      },
    ]);
  });

  it("splits a note from a directory name separated by a single space", () => {
    expect(rows("x/\n├── apps/ our deployables\n└── b")[1]).toMatchObject({
      name: "apps",
      note: "our deployables",
    });
  });

  it.each([
    ["a layout mockup", "+--------+\n| Save   |\n+--------+"],
    ["indented text that is not a branch", "root\n├── a\n   stray line"],
    ["a single branch line", "root\n└── only"],
    ["a branch that starts deeper than its parent", "root\n    └── deep\n└── a"],
  ])("shows %s as preformatted text", (_case, preview) => {
    expect(classifyOptionPreview(preview)).toEqual({ kind: "text", text: preview });
  });

  it("trims trailing blank lines from preformatted text", () => {
    expect(classifyOptionPreview("a   b\n\n")).toEqual({ kind: "text", text: "a   b" });
  });

  it("leaves a preview that fences its own code as markdown", () => {
    const preview = "Adds a retry:\n\n```ts\nretry(3);\n```";

    expect(classifyOptionPreview(preview)).toEqual({ kind: "markdown", text: preview });
  });
});
