// @vitest-environment jsdom

import { cleanup, screen } from "@testing-library/react";
import { renderWithClient as render } from "../../test/render-with-client.tsx";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { TransformationEditor } from "./TransformationEditor.tsx";
import type { ContextPart } from "../../lib/types.ts";

afterEach(cleanup);

describe("TransformationEditor", () => {
  it("preserves the draft and reports a rejected save", async () => {
    const user = userEvent.setup();
    render(
      <TransformationEditor
        onCreate={async () => {
          throw new Error("Proxy unavailable");
        }}
      />,
    );
    await user.type(screen.getByLabelText("Name"), "Keep my draft");
    await user.type(screen.getByLabelText("Find"), "original");
    await user.click(screen.getByRole("button", { name: "Add transformation" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Proxy unavailable");
    expect(screen.getByLabelText("Name")).toHaveProperty("value", "Keep my draft");
    expect(screen.getByLabelText("Find")).toHaveProperty("value", "original");
  });

  it("creates a globally scoped literal replacement", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    render(<TransformationEditor onCreate={onCreate} />);

    await user.type(screen.getByLabelText("Name"), "Smoke rewrite");
    await user.type(screen.getByLabelText("Find"), "original-smoke");
    await user.type(screen.getByLabelText("Replace with"), "transformed-smoke");
    await user.click(screen.getByRole("button", { name: "Add transformation" }));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Smoke rewrite",
        enabled: true,
        scope: {},
        target: { field: "message_text" },
        operation: {
          type: "replace_all",
          find: "original-smoke",
          replacement: "transformed-smoke",
        },
      }),
    );
  });

  it("targets a classified part by identifier", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    const selectedPart: ContextPart = {
      id: "skills",
      name: "Skills instructions",
      identifier: "segment:skills",
      text: "skills",
      characters: 6,
      estimatedTokens: 2,
      digest: "a".repeat(64),
      path: "input[0].content[0].text",
      phase: "inference",
      kind: "message",
    };
    render(<TransformationEditor onCreate={onCreate} selectedPart={selectedPart} />);

    await user.type(screen.getByLabelText("Name"), "Trim skills");
    await user.selectOptions(screen.getByLabelText("Operation"), "delete_part");
    await user.click(screen.getByRole("button", { name: "Add transformation" }));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { field: "message_text", identifier: "segment:skills" },
      }),
    );
  });

  it("scopes a selected-text replacement to its stable Codex segment", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    const selectedPart: ContextPart = {
      id: "plugins",
      name: "Plugins instructions",
      identifier: "segment:plugins",
      text: "shared text",
      characters: 11,
      estimatedTokens: 3,
      digest: "b".repeat(64),
      path: "input[0].content[0].text",
      phase: "inference",
      kind: "message",
    };
    render(
      <TransformationEditor onCreate={onCreate} selectedPart={selectedPart} initialFind="shared" />,
    );

    expect(screen.getByText("Scope")).toBeTruthy();
    expect(screen.queryByText("Scope and safety")).toBeNull();
    expect((screen.getByLabelText("Codex segment") as HTMLSelectElement).value).toBe(
      "segment:plugins",
    );
    await user.type(screen.getByLabelText("Name"), "Scoped plugin rewrite");
    await user.type(screen.getByLabelText("Replace with"), "short");
    await user.click(screen.getByRole("button", { name: "Add transformation" }));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { segments: ["segment:plugins"] },
        target: { field: "message_text" },
      }),
    );
  });

  it("scopes a replacement to the selected structured tool definition", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    const selectedPart: ContextPart = {
      id: "exec",
      name: "functions.exec",
      identifier: "tool:functions.exec",
      text: "definition",
      description: "Execute commands safely",
      characters: 10,
      estimatedTokens: 3,
      digest: "c".repeat(64),
      path: "input[0].tools[0].tools[0]",
      phase: "prewarm",
      kind: "tool",
    };
    render(
      <TransformationEditor
        onCreate={onCreate}
        selectedPart={selectedPart}
        initialFind="commands"
      />,
    );

    expect((screen.getByLabelText("Tool definition") as HTMLInputElement).value).toBe(
      "tool:functions.exec",
    );
    await user.type(screen.getByLabelText("Name"), "Trim exec");
    await user.type(screen.getByLabelText("Replace with"), "tasks");
    await user.click(screen.getByRole("button", { name: "Add transformation" }));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { tools: ["tool:functions.exec"] },
        target: { field: "tool_description" },
      }),
    );
  });

  it("targets a decoded string at an exact structured tool JSON path", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    const selectedPart: ContextPart = {
      id: "wait",
      name: "functions.wait",
      identifier: "tool:functions.wait",
      text: "definition",
      description: "Wait for output",
      json: "{}",
      characters: 10,
      estimatedTokens: 3,
      digest: "d".repeat(64),
      path: "input[0].tools[0].tools[0]",
      phase: "prewarm",
      kind: "tool",
    };
    render(
      <TransformationEditor
        onCreate={onCreate}
        selectedPart={selectedPart}
        initialFind={"First line\nSecond line"}
        initialJsonPath={["parameters", "variants", 0, "description"]}
      />,
    );

    expect((screen.getByLabelText("Target field") as HTMLSelectElement).value).toBe("json_value");
    expect((screen.getByLabelText("JSON path") as HTMLInputElement).value).toBe(
      '["parameters","variants",0,"description"]',
    );
    await user.type(screen.getByLabelText("Name"), "Shorten variant");
    await user.type(screen.getByLabelText("Replace with"), "Short");
    await user.click(screen.getByRole("button", { name: "Add transformation" }));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { tools: ["tool:functions.wait"] },
        target: {
          field: "json_value",
          jsonPath: ["parameters", "variants", 0, "description"],
        },
        operation: {
          type: "replace_all",
          find: "First line\nSecond line",
          replacement: "Short",
        },
      }),
    );
  });
});
