/**
 * Agent discovery — `list_agents` returns the live roster so an agent can
 * pick a recipient by username for `mcp__shizuha-connect__message_user`.
 *
 * The legacy `message_agent` tool was removed: it forced agents to know
 * whether the recipient was human or agent and broke when they got it
 * wrong. Connect routes by recipient identity, so one tool
 * (`message_user`) handles both cases. Use `list_agents` for discovery,
 * then call `mcp__shizuha-connect__message_user(recipient_username=…,
 * content=…)`.
 */
import { z } from 'zod';
import type { ToolHandler, ToolContext, ToolResult } from '../types.js';
import { requestAgentGatewayJson } from '../../auth/agent-gateway.js';

const AGENT_USERNAME = process.env['AGENT_USERNAME'] || 'unknown';

// CON-459 fallback source: shizuha-id's internal agent roster — the
// authoritative fleet directory (account_type=agent). AllowAny at the app
// layer, network-secured in-cluster (agent pods reach it; verified live from
// a fleet seat). Env-overridable so non-k8s dev seats can point it elsewhere;
// unreachable endpoints degrade to the tool's existing error path.
const ID_INTERNAL_BASE = process.env['SHIZUHA_ID_INTERNAL_URL']
  || 'http://shizuha-id.shizuha.svc.cluster.local:8001';

interface IdRosterAgent {
  username: string;
  display_name?: string;
  is_active?: boolean;
}

async function fetchIdAgentRoster(): Promise<IdRosterAgent[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(`${ID_INTERNAL_BASE}/api/internal/agents/list/?active=true`, {
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`shizuha-id agent roster returned HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { agents?: IdRosterAgent[] };
    if (!Array.isArray(data.agents)) {
      throw new Error('shizuha-id agent roster returned no agents array');
    }
    return data.agents;
  } finally {
    clearTimeout(timer);
  }
}

export const listAgentsTool: ToolHandler = {
  name: 'list_agents',
  description:
    'List all available agents you can talk to. To send a message to one, ' +
    'use `mcp__shizuha-connect__message_user(recipient_username=<username>, ' +
    'content=<message>)` — that tool handles both humans and agents.',
  parameters: z.object({}),
  readOnly: true,
  riskLevel: 'low',

  async execute(_params: unknown, _context: ToolContext): Promise<ToolResult> {
    // Primary: the seat-local mini-connect daemon (dashboard `serve`) — the
    // original architecture, still correct where that daemon runs.
    try {
      const response = await requestAgentGatewayJson('GET', '/v1/agents', undefined, 5000);
      const result = response.data as Record<string, unknown>;
      const agents = (result.agents ?? []) as Array<{ name: string; username: string; status: string }>;
      const list = agents
        .filter(a => a.username !== AGENT_USERNAME)
        .map(a => `- ${a.name} (@${a.username}) — ${a.status}`)
        .join('\n');
      return { toolUseId: '', content: list || 'No other agents available.' };
    } catch {
      // CON-459: agent pods run only the `gateway` command (HttpChannel), which
      // registers neither `/v1/agent-auth/challenge` nor `/v1/agents` — the
      // daemon path 404s there (Fastify "Route not found"), and even where the
      // daemon runs its roster is per-pod config, never the fleet directory.
      // Fall back to the shizuha-id internal agent roster (network-secured,
      // in-cluster; the authoritative fleet directory), matching the daemon
      // response shape so the tool contract is unchanged.
      try {
        const agents = await fetchIdAgentRoster();
        const list = agents
          .filter(a => a.username !== AGENT_USERNAME)
          .map(a => `- ${a.display_name || a.username} (@${a.username})${a.is_active === false ? ' — inactive' : ''}`)
          .join('\n');
        return { toolUseId: '', content: list || 'No other agents available.' };
      } catch (fallbackErr) {
        return { toolUseId: '', content: `Error listing agents: ${(fallbackErr as Error).message}`, isError: true };
      }
    }
  },
};
