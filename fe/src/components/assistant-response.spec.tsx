// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import AssistantResponse from "./assistant-response";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
async function render(content: string, streaming = false) {
  await act(async () => root.render(createElement(AssistantResponse, { content, streaming })));
}

describe("assistant response", () => {
  it("renders mixed Markdown with semantic elements and scrollable tables", async () => {
    await render("## Answer\n\nA **friendly** answer with *emphasis* and ~~old text~~.\n\n- First\n- Second\n\n1. Step one\n2. Step two\n\n> A quotation\n\n| Item | Value |\n| --- | --- |\n| Refund | 14 days |\n\n```python\nprint('hello')\n```\n\n[More](https://example.com/docs)");
    expect(container.querySelector("h2")?.textContent).toBe("Answer");
    expect(container.querySelector("strong")?.textContent).toBe("friendly");
    expect(container.querySelector("em")?.textContent).toBe("emphasis");
    expect(container.querySelector("del")?.textContent).toBe("old text");
    expect(container.querySelectorAll("ul li")).toHaveLength(2);
    expect(container.querySelectorAll("ol li")).toHaveLength(2);
    expect(container.querySelector("blockquote")?.textContent).toContain("A quotation");
    expect(container.querySelector('[role="region"][tabindex="0"] table td')?.textContent).toBe("Refund");
    expect(container.querySelector("pre code.language-python")?.textContent).toContain("print('hello')");
    const link = container.querySelector("a")!;
    expect(link.href).toBe("https://example.com/docs");
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
  });

  it("hides citations in prose while retaining inline and fenced code", async () => {
    await render("The answer [S1][S99] is **supported [S2]**.\n\n`[S1]`\n\n```text\nExample [S2]\n```");
    expect(container.querySelector("p")?.textContent).toBe("The answer is supported.");
    expect(container.querySelector("strong")?.textContent).toBe("supported");
    expect(container.querySelector("p code")?.textContent).toBe("[S1]");
    expect(container.querySelector("pre code")?.textContent).toBe("Example [S2]\n");
  });

  it("suppresses citation fragments as they arrive and renders incomplete Markdown", async () => {
    for (const suffix of ["[", "[S", "[S1", "[S12", "[S12]"]) {
      await render(`Answer ${suffix}`, true);
      expect(container.textContent).toBe("Answer");
    }
    await render("Answer [S12].\n\n**More", true);
    expect(container.textContent).toContain("Answer.");
    expect(container.textContent).toContain("More");
    await render("Answer [S12].\n\n**More details**");
    expect(container.querySelector("strong")?.textContent).toBe("More details");
    await render("Literal [S12", false);
    expect(container.textContent).toBe("Literal [S12");
  });

  it("does not execute raw HTML or render unsafe links and images", async () => {
    await render('<script>alert(1)</script>\n\n<img src="https://example.com/x" onerror="alert(1)">\n\n[Bad](javascript:alert%281%29) [File](file:///etc/passwd) [Relative](/private)\n\n![Blocked](data:image/svg+xml,test)');
    expect(container.querySelector("script, img, a")).toBeNull();
    expect(container.textContent).toContain("Bad");
    expect(container.textContent).toContain("Blocked");
  });

  it("renders remote images, falls back to alt text, and recovers for a new URL", async () => {
    await render('![A diagram](https://example.com/diagram.png "Diagram")');
    const image = container.querySelector("img")!;
    expect(image.src).toBe("https://example.com/diagram.png");
    expect(image.alt).toBe("A diagram");
    expect(image.getAttribute("loading")).toBe("lazy");
    expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
    await act(async () => image.dispatchEvent(new Event("error")));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("A diagram");
    await render("![New diagram](http://example.com/new.png)");
    expect(container.querySelector("img")?.src).toBe("http://example.com/new.png");
  });
});
