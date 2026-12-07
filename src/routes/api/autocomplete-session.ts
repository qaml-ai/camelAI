import type { Route } from "./+types/autocomplete-session";
import {
  handleAutocompleteSessionRequest,
  jsonNoStore,
} from "@/lib/autocomplete-session.server";

export async function loader() {
  return jsonNoStore({ error: "Method not allowed" }, 405, { Allow: "POST" });
}

export async function action({ request, context }: Route.ActionArgs) {
  return handleAutocompleteSessionRequest(request, context);
}
