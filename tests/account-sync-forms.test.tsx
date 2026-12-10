import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, redirect, RouterProvider } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { LoginForm } from "@/components/auth/login-form";
import { SignupForm } from "@/components/auth/signup-form";
import { announceAccountChange } from "@/lib/account-sync.client";

vi.mock("@/lib/account-sync.client", () => ({ announceAccountChange: vi.fn() }));
vi.mock("@/components/ui/radial-grid-background", () => ({ RadialGridBackground: () => null }));
vi.mock("@/components/ui/slot-machine-prompt", () => ({ SlotMachinePrompt: () => null }));

beforeEach(() => vi.clearAllMocks());

it.each(["login", "signup"])("announces a successful %s before auth revalidation redirects the form", async kind => {
  const revalidation = Promise.withResolvers<Response>();
  const router = createMemoryRouter([
    {
      path: "/" + kind, id: "auth", loader: () => revalidation.promise,
      element: kind === "login"
        ? <LoginForm redirectTo="/chat" />
        : <SignupForm redirectTo="/chat" emailSignupEnabled turnstileSiteKey={null} turnstileAction="email_signup" />,
    },
    { path: "/api/auth/" + kind, action: () => ({ success: true }) },
    { path: "/chat", element: <p>Chat</p> },
  ], { initialEntries: ["/" + kind], hydrationData: { loaderData: { auth: null } } });
  render(<RouterProvider router={router} />);
  fireEvent.change(screen.getByLabelText("Email"), { target: { value: "member@example.com" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
  if (kind === "signup") fireEvent.change(screen.getByLabelText("Confirm password"), { target: { value: "password123" } });
  expect(announceAccountChange).not.toHaveBeenCalled();
  fireEvent.submit(screen.getByLabelText("Password").closest("form")!);
  await waitFor(() => expect(announceAccountChange).toHaveBeenCalledOnce());
  expect(router.state.location.pathname).toBe("/" + kind);
  await act(async () => revalidation.resolve(redirect("/chat")));
  expect(screen.getByText("Chat")).toBeInTheDocument();
  expect(announceAccountChange).toHaveBeenCalledOnce();
  router.dispose();
});
