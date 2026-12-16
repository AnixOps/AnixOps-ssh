import { describe, expect, it } from "vitest";
import { layoutChecksum, parseLayout, toPaneTree, withChecksum, MAX_LAYOUT_DEPTH, cellPanes, firstPane } from "./layout";
import { leaves } from "../panes";

describe("layout checksum", () => {
  it("matches what tmux prints", () => {
    // Taken from tmux 3.4: the window layout of a window with one pane, and with two.
    expect(parseLayout("b25d,80x24,0,0,0")).not.toBeNull();
    expect(parseLayout("a87d,100x30,0,0,0")).not.toBeNull();
    expect(parseLayout("6b8b,100x30,0,0{50x30,0,0,0,49x30,51,0,1}")).not.toBeNull();
  });

  it("computes tmux's 16 bit rotating sum", () => {
    expect(layoutChecksum("")).toBe(0);
    expect(layoutChecksum("80x24,0,0,0").toString(16)).toBe("b25d");
    expect(withChecksum("80x24,0,0,0")).toBe("b25d,80x24,0,0,0");
  });
});

describe("parseLayout", () => {
  it("parses a single pane", () => {
    expect(parseLayout("b25d,80x24,0,0,0")).toEqual({ cols: 80, rows: 24, x: 0, y: 0, pane: "%0", axis: null, children: [] });
  });

  it("parses a side by side split", () => {
    const root = parseLayout(withChecksum("100x30,0,0{50x30,0,0,0,49x30,51,0,1}"));
    expect(root?.axis).toBe("row");
    expect(root?.children.map((c) => [c.pane, c.cols, c.x])).toEqual([["%0", 50, 0], ["%1", 49, 51]]);
  });

  it("parses a stacked split and nesting", () => {
    const root = parseLayout(withChecksum("159x48,0,0{79x48,0,0,0,79x48,80,0[79x24,80,0,1,79x23,80,25,2]}"));
    expect(root?.axis).toBe("row");
    expect(root?.children[1].axis).toBe("col");
    expect(cellPanes(root!).map((c) => c.pane)).toEqual(["%0", "%1", "%2"]);
    expect(firstPane(root!.children[1])).toBe("%1");
  });

  it("parses three children in one node", () => {
    const root = parseLayout(withChecksum("90x10,0,0{30x10,0,0,0,29x10,31,0,1,29x10,61,0,2}"));
    expect(root?.children).toHaveLength(3);
  });

  it("rejects a checksum that does not match", () => {
    expect(parseLayout("0000,80x24,0,0,0")).toBeNull();
    expect(parseLayout("b25e,80x24,0,0,0")).toBeNull();
    expect(parseLayout("B25D,80x24,0,0,0")).toBeNull();
  });

  it("rejects malformed trees even with a valid checksum", () => {
    for (const body of [
      "80x24,0,0",
      "80x24,0,0,",
      "80x24,0,0,x",
      "80x24,0,0{40x24,0,0,0}",
      "80x24,0,0{40x24,0,0,0,39x24,41,0,1",
      "80x24,0,0{40x24,0,0,0,39x24,41,0,1]",
      "80x24,0,0,0,",
      "80x24,0,0,0trailing",
      "0x24,0,0,0",
      "99999999x24,0,0,0",
      "80x24,0,0{}",
      "80x24,-1,0,0",
      "",
    ]) {
      expect(parseLayout(withChecksum(body)), body).toBeNull();
    }
  });

  it("rejects too short, too long and too deep layouts", () => {
    expect(parseLayout("")).toBeNull();
    expect(parseLayout("b25d")).toBeNull();
    expect(parseLayout(withChecksum(`80x24,0,0,${"1".repeat(9000)}`))).toBeNull();
    let body = "1x1,0,0,0";
    for (let i = 0; i < MAX_LAYOUT_DEPTH + 2; i += 1) body = `1x1,0,0{${body},1x1,0,0,1}`;
    expect(parseLayout(withChecksum(body))).toBeNull();
  });

  it("rejects too many children", () => {
    const kids = Array.from({ length: 70 }, (_, i) => `1x1,${i},0,${i}`).join(",");
    expect(parseLayout(withChecksum(`70x1,0,0{${kids}}`))).toBeNull();
  });
});

describe("toPaneTree", () => {
  const id = (pane: string) => `p${pane}`;

  it("makes a leaf for one pane", () => {
    const { tree, splits } = toPaneTree(parseLayout("b25d,80x24,0,0,0")!, "@0", id);
    expect(tree).toEqual({ type: "leaf", id: "p%0" });
    expect(splits).toEqual([]);
  });

  it("splits with the axis and the share of the cells", () => {
    const { tree, splits } = toPaneTree(parseLayout(withChecksum("101x30,0,0{50x30,0,0,0,50x30,51,0,1}"))!, "@2", id);
    expect(tree).toMatchObject({ type: "split", axis: "row", id: "@2/r" });
    if (tree.type === "split") expect(tree.ratio).toBeCloseTo(50.5 / 101, 5);
    expect(splits).toEqual([{ id: "@2/r", axis: "row", first: 50, total: 101, target: "%0" }]);
  });

  it("folds three children into two splits and keeps ids stable", () => {
    const root = parseLayout(withChecksum("92x10,0,0[92x3,0,0,0,92x3,0,4,1,92x2,0,8,2]"))!;
    const a = toPaneTree(root, "@1", id);
    const b = toPaneTree(root, "@1", id);
    expect(leaves(a.tree)).toEqual(["p%0", "p%1", "p%2"]);
    expect(a.tree).toEqual(b.tree);
    expect(a.splits.map((s) => s.axis)).toEqual(["col", "col"]);
    expect(a.splits[0].total).toBe(10);
  });
});
