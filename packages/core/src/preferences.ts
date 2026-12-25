import { randomUUID } from 'node:crypto';
import {
  ConveroomError as E,
  requiredString as str,
  type Core,
  type Preference,
  type Store,
  type Team,
  type TeamSeat,
  type ToolArgs,
} from '../../shared/src/contracts.js';
import { isManagedProduct } from '../../shared/src/products.js';
import { redactPublic } from '../../store/src/index.js';
import { installationAuthority } from './audit.js';
import { seatProfile } from './seat-profile.js';

// V2: what the owner keeps between rooms: the limits a new conducted room starts with, and saved teams.
export const DEFAULT_REWORKS = 2;
const MAX_REWORKS = 5;
export const MAX_SAVED_TEAMS = 100;

// The owner's defaults as policy entries for a new conducted room. A time limit that is off has no entry.
export function conductedLimits(store: Store, ownerId: string): ToolArgs {
  const p = store.get<Preference>('preference', ownerId);
  return p ? { maxTurnMs: p.maxTurnMs, ...(p.maxRequestMs === undefined ? {} : { maxRequestMs: p.maxRequestMs }), maxReworks: p.maxReworks,
    ...(p.maxDurationMs === null ? {} : { maxDurationMs: p.maxDurationMs }) } : {};
}
export const preferencesFor = (store: Store, ownerId: string): Preference[] => {
  const p = store.get<Preference>('preference', ownerId);
  return p ? [p] : [];
};
export const teamsFor = (store: Store, ownerId: string): Team[] =>
  store.list<Team>('team').filter((t) => t.ownerId === ownerId).sort((a, b) => a.createdAt - b.createdAt);

function teamSeats(value: unknown): TeamSeat[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 5) throw new E('invalid_argument', 'A team has two to five agents');
  const seats = value.map((raw: unknown, i): TeamSeat => {
    const where = 'Agent ' + (i + 1);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new E('invalid_argument', where + ' must name a product');
    const { product, model, effort, lead, ...rest } = raw as ToolArgs;
    if (Object.keys(rest).length) throw new E('invalid_argument', where + ' takes only a product, a model, an effort and the lead mark');
    if (typeof product !== 'string' || !isManagedProduct(product)) throw new E('invalid_product', where + ': choose an agent that Converoom can start');
    if (lead !== undefined && typeof lead !== 'boolean') throw new E('invalid_argument', where + ': lead is true for the lead and left out for the others');
    // An empty choice means the agent's own default, as it does when a room is opened.
    const profile = seatProfile({ ...(model ? { model } : {}), ...(effort ? { effort } : {}) }, 'managed');
    return { product, ...profile, ...(lead === true ? { lead: true as const } : {}) };
  });
  if (seats.filter((s) => s.lead).length !== 1) throw new E('invalid_argument', 'A team has exactly one lead');
  return seats;
}

export function mountPreferences(c: Core, deps: { clamp: (key: string, value: number) => number; maxTurnMs: number; maxRequestMs: number }) {
  const { store } = c;
  const limit = (x: ToolArgs, key: 'maxTurnMs' | 'maxRequestMs' | 'maxDurationMs') => {
    const v = x[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 1)
      throw new E('invalid_argument', key + ' must be a number of milliseconds, at least 1' + (key === 'maxDurationMs' ? ', or null for no room time limit' : ''));
    return deps.clamp(key, v);
  };
  c.register('preferences_set', (a, x) => store.transaction(() => {
    c.requireOwner(a);
    if (x.maxReworks !== undefined && (!Number.isInteger(x.maxReworks) || Number(x.maxReworks) < 0 || Number(x.maxReworks) > MAX_REWORKS))
      throw new E('invalid_argument', 'maxReworks must be a whole number from 0 to ' + MAX_REWORKS);
    const current = store.get<Preference>('preference', a.ownerId) ??
      { id: a.ownerId, ownerId: a.ownerId, maxTurnMs: deps.maxTurnMs, maxReworks: DEFAULT_REWORKS, maxDurationMs: null };
    const next: Preference = { ...current,
      ...(x.maxTurnMs === undefined ? {} : { maxTurnMs: limit(x, 'maxTurnMs') }),
      maxRequestMs: x.maxRequestMs === undefined ? current.maxRequestMs ?? deps.maxRequestMs : limit(x, 'maxRequestMs'),
      ...(x.maxReworks === undefined ? {} : { maxReworks: Number(x.maxReworks) }),
      ...(x.maxDurationMs === undefined ? {} : { maxDurationMs: x.maxDurationMs === null ? null : limit(x, 'maxDurationMs') }) };
    store.put('preference', next.id, next);
    installationAuthority(store, a, 'preferences.changed', { maxTurnMs: next.maxTurnMs, maxRequestMs: next.maxRequestMs, maxReworks: next.maxReworks,
      maxDurationMs: next.maxDurationMs });
    return next;
  }));
  c.register('team_save', (a, x) => store.transaction(() => {
    c.requireOwner(a);
    const name = redactPublic(str(x, 'name', 240)).trim();
    if ([...name].length > 60 || /\p{Cc}/u.test(name)) throw new E('invalid_argument', 'A team name is 1 to 60 characters on one line');
    const seats = teamSeats(x.seats);
    const mine = teamsFor(store, a.ownerId), existing = mine.find((t) => t.name === name);
    if (!existing && mine.length >= MAX_SAVED_TEAMS) throw new E('team_limit', 'Delete a saved team before saving another', 409);
    const team: Team = { id: existing?.id ?? randomUUID(), ownerId: a.ownerId, name, seats, createdAt: existing?.createdAt ?? Date.now() };
    store.put('team', team.id, team);
    return team;
  }));
  c.register('team_delete', (a, x) => store.transaction(() => {
    c.requireOwner(a);
    const team = store.get<Team>('team', str(x, 'teamId', 256));
    if (!team || team.ownerId !== a.ownerId) throw new E('team_not_found', 'Saved team not found', 404);
    store.remove('team', team.id);
    return { deleted: true };
  }));
}
