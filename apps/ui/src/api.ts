import { undone } from './undone.js';

export type RecordData = Record<string, unknown>;
export const collections = [
  'rooms',
  'seats',
  'events',
  'interactions',
  'turns',
  'permissions',
  'tasks',
  'attempts',
  'repos',
  'profiles',
  'manifests',
  'verifications',
  'reviews',
  'candidates',
  'resources',
  'members', 'invitations', 'ownerConsents', 'remoteConnections', 'remoteProposals', 'sharedArtefacts', 'interruptedCommands', 'roundRobins', 'checkpoints', 'settings', 'contexts', 'contextRequests', 'threads', 'pins', 'threadSummaries', 'directives',
  'attachments', 'pushBridges', 'toolRules', 'plans', 'conductors', 'results', 'preferences', 'teams', 'seatSkips',
] as const;
export type Snapshot = { [K in (typeof collections)[number]]: RecordData[] } & { discovery: RecordData | null; about: RecordData | null };
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code = 'request_failed',
    public committed: boolean | null = null,
    public retrySafe = false,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
export function isRecord(value: unknown): value is RecordData {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
// A page that stayed open over an upgrade can meet an answer it does not know.
const unknownAnswer = (what: string) => new Error(`This page cannot read Converoom's answer (${what}). Reload the page.`);
export function parseSnapshot(value: unknown): Snapshot {
  if (!isRecord(value)) throw unknownAnswer('state');
  return {
    ...Object.fromEntries(
      collections.map((key) => {
        const items = value[key] ?? [];
        if (!Array.isArray(items) || items.some((item) => !isRecord(item)))
          throw unknownAnswer(key);
        return [key, items];
      }),
    ),
    discovery: isRecord(value.discovery) ? value.discovery : null,
    about: isRecord(value.about) ? value.about : null,
  } as Snapshot;
}
// The server's sentences come without their last full stop. One that ends in an address stays as it is.
export const finished = (text: string) => (!text || /[.!?…]$|:\/\/\S+$/.test(text) ? text : text + '.');
type Transport = (url: string, init?: RequestInit) => Promise<Response>;
export const AWAY = 'Converoom does not answer. Check that it is running.';
const NO_REASON = 'That did not work. Try again.', ADDS = ['room_barge_in', 'result_request_changes', 'shared_artefact_publish'];
// Whether a command can have been done although it failed: no answer came, or only one from a proxy in front of Converoom.
export const unanswered = (cause: unknown) => !(cause instanceof ApiError) || cause.status >= 502;
export function createClient(transport: Transport = (url, init) => fetch(url, init), shared = false) {
  const away = shared ? "The room does not answer. Its owner's computer may be off." : AWAY, ended = `Your session has ended. ${shared ? 'Join the room' : 'Pair this browser'} again.`;
  let csrf = '';
  let generation = 0, policyVersion = 0, roomId = '';
  let lost: { name: string; same: string; key: string; at: number }[] = [];
  async function request(path: string, init?: RequestInit): Promise<unknown> {
    const response = await transport(path, {
      ...init,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...init?.headers },
    }).catch(() => {
      // A server that is away reaches the page only as the browser's "Failed to fetch".
      throw new Error(away);
    });
    const value: unknown = await response.json().catch(() => {
      // An answer that broke off does not say what was done.
      if (response.ok) throw new Error(away);
      return null;
    });
    if (!response.ok) {
      if (response.status === 401) csrf = '';
      const error = isRecord(value) && isRecord(value.error) ? value.error : value;
      throw new ApiError(
        isRecord(error) && typeof error.message === 'string'
          ? finished(error.message)
          // Converoom always says why. An answer without words comes from a proxy in front of it.
          : response.status >= 502 ? away : NO_REASON,
        response.status,
        isRecord(error) && typeof error.code === 'string' ? error.code : undefined,
        isRecord(error) && typeof error.committed === 'boolean' ? error.committed : null,
        isRecord(error) && error.retrySafe === true,
      );
    }
    return value;
  }
  return {
    async join(id: string, code: string, recovery = false) {
      if (!shared) throw new Error('Shared browser required');
      await request('/shared/v1/join', { method: 'POST', body: JSON.stringify({ roomId: id, code, ...(recovery ? { recovery: true } : {}) }) });
    },
    async pair(code: string) {
      await request('/api/pair', { method: 'POST', body: JSON.stringify({ code }) });
    },
    async session() {
      const value = await request(shared ? '/shared/v1/session' : '/api/session');
      // Reported as a refused session, so the app asks to pair or join again instead of offering Try again.
      if (!isRecord(value) || typeof value.csrf !== 'string' || !value.csrf)
        throw new ApiError(ended, 401);
      csrf = value.csrf;
      if (shared) { roomId = string(value, 'roomId'); generation = Number(value.generation); }
      return value;
    },
    async state(selectedRoom?: string) {
      if (shared) {
        const value = await request('/shared/v1/browser/state');
        if (!isRecord(value) || !isRecord(value.room)) throw unknownAnswer('room');
        policyVersion = Number(value.room.policyVersion);
        return parseSnapshot({ rooms: [value.room], seats: value.seats, events: value.events, turns: value.turns, interactions: value.interactions,
          members: value.members, ownerConsents: value.ownerConsents, sharedArtefacts: value.artefacts });
      }
      return parseSnapshot(await request('/api/state' + (selectedRoom ? '?room=' + encodeURIComponent(selectedRoom) : '')));
    },
    async earlierEvents(id: string, before: number) {
      const value = await request('/api/rooms/' + encodeURIComponent(id) + '/events?before=' + before);
      if (!isRecord(value) || !Array.isArray(value.events) || value.events.some((event) => !isRecord(event)))
        throw unknownAnswer('history');
      return value.events as RecordData[];
    },
    async command(name: string, args: RecordData) {
      if (!csrf) throw new ApiError(ended, 401);
      if (shared && (!policyVersion || args.roomId && args.roomId !== roomId)) throw new ApiError('Choose Refresh, then try again.', 409);
      const value = await request(shared ? name === 'shared_artefact_publish' ? '/shared/v1/artefacts' : '/shared/v1/browser/commands' : name === 'shared_artefact_publish' ? '/api/artefacts' : '/api/commands', {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrf },
        body: JSON.stringify(shared ? name === 'shared_artefact_publish' ? { ...args, roomId, expectedGeneration: generation, expectedPolicyVersion: policyVersion }
          : { name, args: { ...args, roomId, expectedGeneration: generation, expectedPolicyVersion: policyVersion } } : { name, args }),
      });
      return isRecord(value) ? value.result : value;
    },
    // The answer to a command that was done can get lost. The same command keeps its key when it is asked again within a minute, so
    // Converoom answers with what it did the first time and does not do it twice.
    async write(name: string, args: RecordData) {
      lost = lost.filter((before) => Date.now() - before.at < 60000);
      const same = name + JSON.stringify(args), clientKey = lost.find((before) => before.same === same)?.key ?? crypto.randomUUID();
      try {
        const result = await this.command(name, { ...args, clientKey });
        // What was done since can have changed a setting back, or resumed a room, and then the same command is a new one. Only what
        // adds something keeps its key.
        lost = lost.filter((before) => ADDS.includes(before.name) && before.same !== same);
        return result;
      } catch (cause) {
        // A refusal, such as after too many requests, says nothing of an earlier try, so what is remembered stays.
        const unsure = unanswered(cause);
        if (unsure) lost = [...lost.filter((before) => before.same !== same), { name, same, key: clientKey, at: Date.now() }];
        const said = undone(name, args, unsure);
        if (said && cause instanceof Error) cause.message = said + cause.message.replace(NO_REASON, 'Try again.');
        throw cause;
      }
    },
    async exportPage(cursor = 0) { return request('/shared/v1/export?cursor=' + cursor); },
    eventsPath: shared ? '/shared/v1/events' : '/api/events',
  };
}
export const string = (record: RecordData, key: string, fallback = '') =>
  typeof record[key] === 'string' ? (record[key] as string) : fallback;
export const objects = (record: RecordData, key: string): RecordData[] =>
  Array.isArray(record[key]) ? (record[key] as unknown[]).filter(isRecord) : [];
export const list = (record: RecordData, key: string): string[] =>
  Array.isArray(record[key])
    ? (record[key] as unknown[]).filter((item): item is string => typeof item === 'string')
    : [];
