/**
 * Admin API: INTEGRATION_* key rotation backfill (integration-key-reseal.ts).
 *
 *   GET  /api/admin/integration-keys/reseal          job state, gate, non-secret key config
 *   POST /api/admin/integration-keys/reseal          {"action": "start" | "audit" | "step" | "reset"}
 *        start = re-seal every OrgDO/WorkspaceDO under INTEGRATION_KEY_PRIMARY
 *        (needs INTEGRATION_KEY_RESEAL_ENABLED=1 and a primary in the ring);
 *        audit = the same walk as a dry run, counting what is still not on the
 *        primary kid (legacy when no primary). The cron advances a running job
 *        while the gate is on; step advances one page by hand.
 *   POST /api/admin/integration-keys/reseal/target   {"org_id"} | {"workspace_id"}, "dry_run"?: one DO
 *
 * Responses carry counts, kids and row ids only: never key material,
 * ciphertext or plaintext.
 */

import { Hono } from 'hono';
import { openApi } from 'hono-zod-openapi';
import { z } from 'zod';
import type { Env } from '../../types.js';
import {
  IntegrationKeyResealRefusedError,
  getIntegrationKeyResealStatus,
  resealIntegrationKeyTarget,
  resetIntegrationKeyReseal,
  runIntegrationKeyResealStep,
  startIntegrationKeyReseal,
} from '../../integration-key-reseal.js';
import { IntegrationKeyUnavailableError, IntegrationKeyringConfigError } from '../../../../../src/lib/integration-crypto.js';
import { ErrorSchema } from './schemas.js';

type HonoEnv = { Bindings: Env };

const ObjectSchema = z.record(z.string(), z.unknown());

export const integrationKeyRoutes = new Hono<HonoEnv>();

function isRefusal(error: unknown): error is Error {
  return (
    error instanceof IntegrationKeyResealRefusedError ||
    error instanceof IntegrationKeyUnavailableError ||
    error instanceof IntegrationKeyringConfigError
  );
}

integrationKeyRoutes.get(
  '/integration-keys/reseal',
  openApi({
    summary: 'Integration key reseal job state, gate and key config (kids only)',
    responses: { 200: ObjectSchema },
  }),
  async (c) => c.json(await getIntegrationKeyResealStatus(c.env)),
);

integrationKeyRoutes.post(
  '/integration-keys/reseal',
  openApi({
    summary:
      'Start a reseal, start a dry-run audit, advance one page, or reset the resumable integration key reseal job',
    request: { json: z.object({ action: z.enum(['start', 'audit', 'step', 'reset']) }) },
    responses: { 200: ObjectSchema, 409: ErrorSchema },
  }),
  async (c) => {
    const { action } = c.req.valid('json');
    try {
      if (action === 'start') return c.json(await startIntegrationKeyReseal(c.env, { dryRun: false }));
      if (action === 'audit') return c.json(await startIntegrationKeyReseal(c.env, { dryRun: true }));
      if (action === 'reset') return c.json(await resetIntegrationKeyReseal(c.env));
      return c.json(await runIntegrationKeyResealStep(c.env));
    } catch (error) {
      if (isRefusal(error)) return c.json({ error: error.message }, 409);
      throw error;
    }
  },
);

integrationKeyRoutes.post(
  '/integration-keys/reseal/target',
  openApi({
    summary: 'Re-seal (or audit, the default) one OrgDO or WorkspaceDO',
    request: {
      json: z
        .object({
          org_id: z.string().min(1).optional(),
          workspace_id: z.string().min(1).optional(),
          dry_run: z.boolean().optional(),
        })
        .refine((value) => Boolean(value.org_id) !== Boolean(value.workspace_id), {
          message: 'Pass exactly one of org_id or workspace_id',
        }),
    },
    responses: { 200: ObjectSchema, 400: ErrorSchema, 409: ErrorSchema },
  }),
  async (c) => {
    const { org_id, workspace_id, dry_run } = c.req.valid('json');
    try {
      return c.json(
        await resealIntegrationKeyTarget(c.env, {
          orgId: org_id,
          workspaceId: workspace_id,
          dryRun: dry_run !== false,
        }),
      );
    } catch (error) {
      if (isRefusal(error)) return c.json({ error: error.message }, 409);
      throw error;
    }
  },
);
