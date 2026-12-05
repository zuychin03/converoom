import { ConveroomError as E, EFFORTS, type Effort, type Seat, type SeatProfile, type ToolArgs } from '../../shared/src/contracts.js';

// FR-56: the adapter checks a profile against what the vendor advertises at each launch; this only bounds its shape.
export function seatProfile(value: unknown, mode: Seat['mode']): SeatProfile | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new E('invalid_argument', 'A profile names a model, an effort or both');
  const { model, effort, ...rest } = value as ToolArgs;
  if (Object.keys(rest).length) throw new E('invalid_argument', 'A profile names only a model and an effort');
  if (model !== undefined && (typeof model !== 'string' || !/^[^\p{Cc}]{1,128}$/u.test(model) || model.trim() !== model))
    throw new E('invalid_argument', 'A model name is 1 to 128 characters on one line');
  if (effort !== undefined && !EFFORTS.includes(effort as Effort)) throw new E('invalid_argument', 'Effort is low, medium, high or max');
  if (model === undefined && effort === undefined) return undefined;
  if (mode !== 'managed')
    throw new E('profile_unsupported', 'Only a managed seat takes a model and effort; an agent in its own conversation keeps its own settings', 409);
  return { ...(model !== undefined ? { model: model as string } : {}), ...(effort !== undefined ? { effort: effort as Effort } : {}) };
}
