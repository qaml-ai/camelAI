import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import InvitationPage from "@/routes/invitations.$orgId.$invitationId";

afterEach(() => vi.unstubAllGlobals());

it("shows Accept and Decline and reloads the invite layout when verification finished in another tab", async () => {
  const user = { id: "invitee", email: "invitee@example.com" };
  const loader = vi.fn(() => ({ user, emailVerified: true }));
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ email: user.email, role: "member", org: { id: "team", name: "Team" } }))
    .mockResolvedValueOnce(Response.json({ success: true, alreadyVerified: true }));
  vi.stubGlobal("fetch", fetch);
  const router = createMemoryRouter([{
    id: "routes/_invite", loader, element: <Outlet />,
    children: [{ path: "/invitations/:orgId/:invitationId", element: <InvitationPage /> }],
  }], {
    initialEntries: ["/invitations/team/invite"],
    hydrationData: { loaderData: { "routes/_invite": { user, emailVerified: false } } },
  });
  render(<RouterProvider router={router} />);
  fireEvent.click(await screen.findByRole("button", { name: "Resend verification email" }));
  expect(await screen.findByRole("button", { name: "Accept invitation" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Decline" })).toBeInTheDocument();
  expect(screen.queryByText(/Sent\. Open the link/)).toBeNull();
  await waitFor(() => expect(loader).toHaveBeenCalledOnce());
  router.dispose();
});
