import { expect, it } from 'vitest';
import { TOOL_DEFINITIONS, validateToolArgs } from '../packages/mcp/src/tools.js';
import { MANAGED_TOOLS } from '../packages/mcp/src/managed.js';
import { PANEL_TOOLS } from '../packages/mcp/src/panel.js';
import { SHARED_READS, SHARED_WRITES } from '../packages/core/src/membership.js';

const tools = TOOL_DEFINITIONS.map((t) => t.name).sort();
// The tools of rooms run by hand, which 0.5.0 took away, and the three that only the owner's interface sends now.
const REMOVED = ['room_create', 'template_list', 'room_start', 'room_set_phase', 'room_set_agenda', 'room_propose_decision', 'host_transfer_request',
  'interaction_resolve', 'interaction_reassign', 'round_robin_propose', 'round_robin_stop', 'thread_create', 'thread_archive', 'thread_summarize',
  'context_pin', 'attempt_rollback', 'task_plan', 'task_claim', 'task_submit', 'verification_request', 'integration_prepare', 'review_submit',
  'room_pause', 'room_resume', 'room_close'];

it('offers an agent only the tools a seat in a conducted room can use', () => {
  expect(tools).toEqual(['adapter_discover', 'artefact_diff', 'artefact_get', 'checkpoint_diff', 'checkpoint_list', 'part_reopen', 'permission_request', 'plan_submit',
    'position_submit', 'review_verdict', 'room_get', 'room_inbox', 'room_join', 'room_leave', 'room_list', 'room_members', 'room_open', 'room_panel', 'room_post', 'room_read',
    'room_usage', 'room_wait', 'runtime_capabilities', 'seat_attach', 'seat_detach', 'session_context_get', 'session_context_import', 'session_context_list',
    'shared_artefact_get', 'shared_artefact_list', 'summary_mark', 'task_get', 'task_heartbeat', 'thread_list', 'turn_cancel', 'turn_claim', 'turn_complete', 'turn_request']);
  expect(REMOVED.filter((name) => tools.includes(name))).toEqual([]);
  expect([...PANEL_TOOLS].sort()).toEqual(['room_join', 'room_open', 'room_panel']);
});

it('tells an agent that calls a removed tool what took its place', () => {
  for (const name of REMOVED)
    expect(() => validateToolArgs(name, { roomId: 'room', clientKey: 'key' }), name).toThrow(new RegExp('^' + name + ' was removed in 0\\.5\\.0\\. \\S'));
  expect(() => validateToolArgs('room_create', { title: 'Room', objective: 'By hand' })).toThrow(/Open a room with room_open/);
  expect(() => validateToolArgs('review_submit', {})).toThrow(/review_verdict/);
  // A name that never was a tool keeps the plain answer.
  expect(() => validateToolArgs('plan_approve', {})).toThrow(/^Unknown room tool$/);
});

it('leaves a managed seat its tools and a participant what a visiting seat needs', () => {
  expect([...MANAGED_TOOLS].sort()).toEqual(['artefact_diff', 'artefact_get', 'checkpoint_diff', 'checkpoint_list', 'part_reopen', 'permission_request', 'plan_submit', 'position_submit', 'review_verdict',
    'room_get', 'room_inbox', 'room_post', 'room_read', 'room_usage', 'room_wait', 'runtime_capabilities', 'session_context_get', 'session_context_import',
    'session_context_list', 'shared_artefact_get', 'shared_artefact_list', 'summary_mark', 'task_get', 'task_heartbeat', 'thread_list']);
  expect([...MANAGED_TOOLS].filter((name) => !tools.includes(name))).toEqual([]);
  expect([...SHARED_WRITES].sort()).toEqual(['owner_consent_update', 'position_submit', 'review_verdict', 'room_leave', 'room_post', 'session_context_import', 'shared_artefact_publish',
    'summary_mark', 'turn_cancel', 'turn_claim', 'turn_complete', 'turn_request']);
  // The participant's page checks every command but these two against the tool table, so each of the others must be in it.
  expect([...SHARED_READS, ...SHARED_WRITES].filter((name) => !tools.includes(name)).sort()).toEqual(['owner_consent_update', 'shared_artefact_publish']);
});
