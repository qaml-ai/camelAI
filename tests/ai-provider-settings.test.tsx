import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, it, vi } from "vitest";
import AiProviderPage from "@/routes/_app.settings.organization.ai-provider";

vi.mock("@/lib/auth.server", () => ({}));
vi.mock("@/lib/cloudflare.server", () => ({}));

it("keeps a Gemini draft bound to its provider across Test and clears it on config or org changes", async () => {
  const path = "/settings/organization/ai-provider";
  let orgId = "org_a";
  let updatedAt = 1;
  const submit = vi.fn();
  const router = createMemoryRouter([{
    path,
    Component: AiProviderPage,
    loader: () => ({
      orgId, selfhostAiProvider: null, openAiSubscription: null,
      config: {
        provider: "custom", key_hint: "old-key...", updated_at: updatedAt,
        config: { custom_name: "Old", custom_base_url: "https://old.example.com", custom_model_id: "model" },
      },
    }),
    action: async ({ request }) => {
      submit(await request.json());
      return { success: true, message: "Key is valid" };
    },
  }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  const enterDraft = () => {
    fireEvent.click(screen.getByRole("radio", { name: "Gemini" }));
    fireEvent.change(screen.getByLabelText("Gemini API key"), { target: { value: "gemini-fixture" } });
  };
  const test = await screen.findByRole("button", { name: "Test" });
  enterDraft();
  fireEvent.click(test);
  await waitFor(() => expect(submit).toHaveBeenCalledWith({ scopeOrgId: orgId, intent: "testProvider" }));
  const replace = screen.getByRole("button", { name: "Replace key" });
  await waitFor(() => expect(replace).toBeEnabled());
  expect(screen.getByLabelText("Gemini API key")).toHaveValue("gemini-fixture");
  fireEvent.click(replace);
  await waitFor(() => expect(submit).toHaveBeenLastCalledWith({
    scopeOrgId: orgId, intent: "setProvider", provider: "gemini", api_key: "gemini-fixture",
  }));
  await waitFor(() => expect(screen.getByLabelText("Gemini API key")).toHaveValue(""));
  enterDraft();
  updatedAt++;
  await act(() => router.revalidate());
  expect(screen.getByLabelText("API key")).toHaveValue("");
  enterDraft();
  orgId = "org_b";
  await act(() => router.revalidate());
  expect(screen.getByLabelText("API key")).toHaveValue("");
  router.dispose();
});
