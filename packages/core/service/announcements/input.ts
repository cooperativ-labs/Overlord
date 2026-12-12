import {
  ANNOUNCEMENT_CLAIM_UPDATE_ACTIONS,
  ANNOUNCEMENT_MAX_CLAIM_UPDATES,
  ANNOUNCEMENT_MAX_CLAIMS_PER_KIND,
  ANNOUNCEMENT_TEXT_LIMITS as LIMITS,
  type AnnouncementClaimUpdateAction
} from '@overlord/contract';

import { ServiceError } from '../errors.js';

/** Validation and normalization of caller-supplied announcement and claim input. */

export function invalid(message: string, details?: unknown): ServiceError {
  return new ServiceError(message, 'invalid_input', 400, details);
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;

export function requiredText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') throw invalid(`${label} is required`);
  const text = value.trim();
  if (!text) throw invalid(`${label} is required`);
  if (text.length > max) throw invalid(`${label} must be at most ${max} characters`);
  if (CONTROL_CHARS.test(text)) throw invalid(`${label} must not contain control characters`);
  return text;
}

export function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return requiredText(value, label, max);
}

/** The intended merge target, e.g. `main`. A leading `refs/heads/` is dropped. */
export function normalizeTargetBranch(value: unknown): string {
  const raw = requiredText(value, 'targetBranch', LIMITS.targetBranch + 'refs/heads/'.length);
  const branch = raw.startsWith('refs/heads/') ? raw.slice('refs/heads/'.length) : raw;
  if (!branch || branch.length > LIMITS.targetBranch || ANY_CONTROL_OR_SPACE.test(branch)) {
    throw invalid('targetBranch must be a branch name without spaces');
  }
  return branch;
}

/**
 * A repository-relative path naming a numbering sequence: a version file or an
 * ADR directory. Backslashes become slashes; `./`, repeated and trailing
 * slashes are dropped, so `docs/decisions/` and `./docs/decisions` are the same
 * sequence. Absolute paths and `..` segments are refused.
 */
export function normalizeRepositoryPath(value: unknown, label: string): string {
  const raw = requiredText(value, label, LIMITS.path);
  const segments = raw
    .replace(/\\/g, '/')
    .split('/')
    .filter(segment => segment !== '' && segment !== '.');
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
    throw invalid(`${label} must be relative to the repository root`);
  }
  if (segments.length === 0) throw invalid(`${label} is required`);
  if (segments.some(segment => segment === '..')) {
    throw invalid(`${label} must not contain .. segments`);
  }
  return segments.join('/');
}

function normalizeAdrNumber(value: unknown): string {
  const text =
    typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d{1,9}$/.test(text)) throw invalid('ADR claim number must be a non-negative integer');
  return String(Number(text));
}

export type ClaimInput =
  | {
      kind: 'version';
      path: string;
      field: string | null;
      value: string;
      impact: string | null;
      replacesClaimId: string | null;
    }
  | {
      kind: 'adr';
      path: string;
      value: string;
      title: string;
      expectedDecision: string;
      replacesClaimId: string | null;
    };

const VERSION_CLAIM_KEYS = new Set(['path', 'field', 'version', 'impact', 'replacesClaimId']);
const ADR_CLAIM_KEYS = new Set(['path', 'number', 'title', 'expectedDecision', 'replacesClaimId']);

function asObject(value: unknown, label: string, allowed: Set<string>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(`${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(key => !allowed.has(key));
  if (unknownKeys.length > 0) {
    throw invalid(`${label} has unknown fields: ${unknownKeys.join(', ')}`, {
      allowedFields: [...allowed]
    });
  }
  return record;
}

function replacesClaimIdInput(value: unknown, allowReplacement: boolean): string | null {
  if (value === undefined || value === null) return null;
  if (!allowReplacement) throw invalid('replacesClaimId is accepted only by announcement-update');
  return requiredText(value, 'replacesClaimId', 100);
}

function parseVersionClaimInput(
  value: unknown,
  { allowReplacement = false }: { allowReplacement?: boolean } = {}
): ClaimInput {
  const record = asObject(value, 'version claim', VERSION_CLAIM_KEYS);
  return {
    kind: 'version',
    path: normalizeRepositoryPath(record.path, 'version claim path'),
    field: optionalText(record.field, 'version claim field', LIMITS.field),
    value: requiredText(record.version, 'version claim version', LIMITS.version),
    impact: optionalText(record.impact, 'version claim impact', LIMITS.impact),
    replacesClaimId: replacesClaimIdInput(record.replacesClaimId, allowReplacement)
  };
}

function parseAdrClaimInput(
  value: unknown,
  { allowReplacement = false }: { allowReplacement?: boolean } = {}
): ClaimInput {
  const record = asObject(value, 'ADR claim', ADR_CLAIM_KEYS);
  return {
    kind: 'adr',
    path: normalizeRepositoryPath(record.path, 'ADR claim path'),
    value: normalizeAdrNumber(record.number),
    title: requiredText(record.title, 'ADR claim title', LIMITS.title),
    expectedDecision: requiredText(
      record.expectedDecision,
      'ADR claim expectedDecision',
      LIMITS.expectedDecision
    ),
    replacesClaimId: replacesClaimIdInput(record.replacesClaimId, allowReplacement)
  };
}

export function parseClaimArrays({
  versionClaims,
  adrClaims,
  allowReplacement
}: {
  versionClaims: unknown;
  adrClaims: unknown;
  allowReplacement: boolean;
}): ClaimInput[] {
  const read = (input: unknown, label: string): unknown[] => {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input)) throw invalid(`${label} must be an array`);
    if (input.length > ANNOUNCEMENT_MAX_CLAIMS_PER_KIND) {
      throw invalid(`${label} accepts at most ${ANNOUNCEMENT_MAX_CLAIMS_PER_KIND} entries`);
    }
    return input;
  };
  const claims = [
    ...read(versionClaims, 'versionClaims').map(item =>
      parseVersionClaimInput(item, { allowReplacement })
    ),
    ...read(adrClaims, 'adrClaims').map(item => parseAdrClaimInput(item, { allowReplacement }))
  ];
  const values = new Set<string>();
  const sequences = new Set<string>();
  for (const claim of claims) {
    const valueKey = claimValueKey(claim);
    if (values.has(valueKey)) {
      throw invalid(`The request claims ${describeClaim(claim)} twice`);
    }
    values.add(valueKey);
    if (claim.kind === 'version') {
      const sequence = JSON.stringify([claim.path, claim.field ?? '']);
      if (sequences.has(sequence)) {
        throw invalid(
          `Claim one expected version per version sequence; ${claim.path}${claim.field ? ` (${claim.field})` : ''} appears twice`
        );
      }
      sequences.add(sequence);
    }
  }
  return claims;
}

export function claimField(claim: ClaimInput): string | null {
  return claim.kind === 'version' ? claim.field : null;
}

function claimValueKey(claim: {
  kind: string;
  path: string;
  value: string;
  field?: string | null;
}): string {
  return JSON.stringify([claim.kind, claim.path, claim.field ?? '', claim.value]);
}

export function describeClaim(claim: {
  kind: string;
  path: string;
  value: string;
  field?: string | null;
}): string {
  return claim.kind === 'adr'
    ? `ADR ${claim.value} in ${claim.path}`
    : `version ${claim.value} in ${claim.path}${claim.field ? ` (${claim.field})` : ''}`;
}

type ClaimUpdateInput =
  | { claimId: string; action: Exclude<AnnouncementClaimUpdateAction, 'revise'> }
  | {
      claimId: string;
      action: 'revise';
      version?: string;
      impact?: string | null;
      number?: string;
      title?: string;
      expectedDecision?: string;
    };

const CLAIM_UPDATE_KEYS = new Set([
  'claimId',
  'action',
  'version',
  'impact',
  'number',
  'title',
  'expectedDecision'
]);

export function parseClaimUpdates(input: unknown): ClaimUpdateInput[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw invalid('claimUpdates must be an array');
  if (input.length > ANNOUNCEMENT_MAX_CLAIM_UPDATES) {
    throw invalid(`claimUpdates accepts at most ${ANNOUNCEMENT_MAX_CLAIM_UPDATES} entries`);
  }
  const seen = new Set<string>();
  return input.map(item => {
    const record = asObject(item, 'claim update', CLAIM_UPDATE_KEYS);
    const claimId = requiredText(record.claimId, 'claim update claimId', 100);
    if (seen.has(claimId)) throw invalid(`Claim ${claimId} appears twice in claimUpdates`);
    seen.add(claimId);
    const action = ANNOUNCEMENT_CLAIM_UPDATE_ACTIONS.find(value => value === record.action);
    if (!action) {
      const [revise, withdraw, fulfill] = ANNOUNCEMENT_CLAIM_UPDATE_ACTIONS;
      throw invalid(`claim update action must be ${revise}, ${withdraw} or ${fulfill}`);
    }
    if (action === 'withdraw' || action === 'fulfill') {
      const extra = ['version', 'impact', 'number', 'title', 'expectedDecision'].filter(
        key => record[key] !== undefined
      );
      if (extra.length > 0) {
        throw invalid(`A ${action} claim update takes only claimId and action`);
      }
      return { claimId, action };
    }
    const revise: ClaimUpdateInput = { claimId, action: 'revise' };
    if (record.version !== undefined) {
      revise.version = requiredText(record.version, 'claim update version', LIMITS.version);
    }
    if (record.impact !== undefined) {
      revise.impact = optionalText(record.impact, 'claim update impact', LIMITS.impact);
    }
    if (record.number !== undefined) revise.number = normalizeAdrNumber(record.number);
    if (record.title !== undefined) {
      revise.title = requiredText(record.title, 'claim update title', LIMITS.title);
    }
    if (record.expectedDecision !== undefined) {
      revise.expectedDecision = requiredText(
        record.expectedDecision,
        'claim update expectedDecision',
        LIMITS.expectedDecision
      );
    }
    if (
      revise.version === undefined &&
      revise.impact === undefined &&
      revise.number === undefined &&
      revise.title === undefined &&
      revise.expectedDecision === undefined
    ) {
      throw invalid('A revise claim update needs at least one field to change');
    }
    return revise;
  });
}
