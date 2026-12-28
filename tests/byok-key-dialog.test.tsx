import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ByokKeyDialog } from "@/components/onboarding/byok-key-dialog";
import type { OnboardingByokProvider } from "@/lib/byok-providers";

it("clears the previous provider key and accepts a masked Gemini key", () => {
  const submit = vi.fn();
  function Dialog() {
    const [provider, setProvider] = useState<OnboardingByokProvider>("openrouter");
    const [key, setKey] = useState("sk-or-previous");
    return (
      <ByokKeyDialog
        open
        onOpenChange={vi.fn()}
        selectedProvider={provider}
        onProviderChange={setProvider}
        apiKey={key}
        onApiKeyChange={setKey}
        awsRegion="us-east-1"
        onAwsRegionChange={vi.fn()}
        onSubmit={() => submit(provider, key)}
        isSubmitting={false}
      />
    );
  }
  render(<Dialog />);
  fireEvent.click(screen.getByRole("radio", { name: "Gemini" }));
  expect(screen.getByText(/Gemini 4 Neon.*Gemini 3.8 Flash/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /Google AI Studio/ }))
    .toHaveAttribute("href", "https://aistudio.google.com/apikey");
  const input = screen.getByLabelText("Gemini API key");
  const button = screen.getByRole("button", { name: "Continue" });
  expect(input).toHaveAttribute("type", "password");
  expect(input).toHaveValue("");
  expect(button).toBeDisabled();
  fireEvent.change(input, { target: { value: "gemini-fixture" } });
  fireEvent.click(button);
  expect(submit).toHaveBeenCalledWith("gemini", "gemini-fixture");
});
