import { DurableObject } from "cloudflare:workers";
import type { User } from "../../../src/types";
import type { UserDO } from "./identity/user-do";
import type { OrgDO } from "./identity/org-do";

const SIGNUP_STATE_KEY = "password_signup";

interface SignupEnv {
  USER: DurableObjectNamespace<UserDO>;
  ORG: DurableObjectNamespace<OrgDO>;
  EMAIL_TO_USER: KVNamespace;
}

interface PasswordSignupState {
  version?: 2;
  attemptId: string;
  email: string;
  orgName?: string;
  userId: string;
  orgId: string;
  workspaceId: string;
  completedAt?: number;
}

export interface CompletePasswordSignupInput {
  attemptId: string;
  email: string;
  password: string;
  name: string | null;
  signupIp: string | null;
}

export type CompletePasswordSignupResult =
  | { status: "exists" }
  | { status: "completed"; userId: string; user: User }
  | {
      status: "ready";
      userId: string;
      user: User;
      orgId: string;
      workspaceId: string;
    };

/**
 * One instance per normalized email. It serializes signup attempts and keeps
 * the stable ids needed to resume cross-Durable-Object provisioning.
 */
export class SignupDO extends DurableObject<SignupEnv> {
  async completePasswordSignupV2(
    input: CompletePasswordSignupInput,
  ): Promise<CompletePasswordSignupResult> {
    return this.ctx.blockConcurrencyWhile(() =>
      this.runPasswordSignup(input),
    );
  }

  // Compat for the previous main Worker; remove after rollout.
  async completePasswordSignup(input: CompletePasswordSignupInput) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const result = await this.runPasswordSignup(input);
      if (result.status !== "completed") return result;
      const { orgId, workspaceId } = this.ctx.storage.kv.get<PasswordSignupState>(SIGNUP_STATE_KEY)!;
      return { ...result, status: "ready" as const, orgId, workspaceId };
    });
  }

  private async runPasswordSignup(
    input: CompletePasswordSignupInput,
  ): Promise<CompletePasswordSignupResult> {
    const email = input.email.trim().toLowerCase();
    const attemptId = input.attemptId.trim();
    if (!email || !attemptId || attemptId.length > 200) {
      throw new Error("invalid_signup_request");
    }

    let state = this.ctx.storage.kv.get<PasswordSignupState>(SIGNUP_STATE_KEY);
    const mappedUserId = await this.env.EMAIL_TO_USER.get(`email:${email}`);
    if ((state && state.email !== email) || (mappedUserId && mappedUserId !== state?.userId)) {
      return { status: "exists" };
    }

    if (state) {
      const userStub = this.env.USER.get(this.env.USER.idFromName(state.userId));
      // Older attempts published the email mapping without a completion marker.
      if (state.completedAt != null || mappedUserId === state.userId) {
        if (state.attemptId !== attemptId || !await userStub.verifyPassword(input.password)) {
          return { status: "exists" };
        }
        const user = await userStub.getProfile();
        if (!user) throw new Error("signup_profile_missing");
        if (state.completedAt == null) {
          const orgStub = this.env.ORG.get(this.env.ORG.idFromName(state.orgId));
          const member = await orgStub.getActiveOrgMember(state.userId);
          if (member && !await userStub.hasOrg(state.orgId)) {
            await userStub.ensureOrg(state.orgId, member.role, null);
          }
          this.ctx.storage.kv.put(SIGNUP_STATE_KEY, { ...state, completedAt: Date.now() });
        }
        return { status: "completed", userId: state.userId, user };
      }

      if (state.attemptId !== attemptId || !await userStub.getProfile()) {
        // A missing profile may have been hard-deleted. Never re-own its org.
        state = undefined;
      } else if (!await userStub.verifyPassword(input.password)) {
        return { status: "exists" };
      }
    }

    state = {
      ...(state ?? {
        attemptId,
        email,
        orgName: input.name?.trim() || email.split("@")[0],
        userId: crypto.randomUUID(),
        orgId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
      }),
      version: 2,
    };
    this.ctx.storage.kv.put(SIGNUP_STATE_KEY, state);
    const userStub = this.env.USER.get(this.env.USER.idFromName(state.userId));
    const orgStub = this.env.ORG.get(this.env.ORG.idFromName(state.orgId));
    const [user] = await Promise.all([
      userStub.createUser(
        state.userId,
        email,
        input.password,
        input.name,
        input.signupIp,
      ),
      orgStub.createOrg(
        state.orgId,
        state.orgName || input.name?.trim() || email.split("@")[0],
        state.userId,
        "owner",
        state.workspaceId,
      ),
    ]);

    await userStub.ensureOrg(state.orgId, "owner", state.workspaceId);
    await this.env.EMAIL_TO_USER.put(`email:${email}`, state.userId);
    this.ctx.storage.kv.put(SIGNUP_STATE_KEY, { ...state, completedAt: Date.now() });

    return {
      status: "ready",
      userId: state.userId,
      user,
      orgId: state.orgId,
      workspaceId: state.workspaceId,
    };
  }
}
