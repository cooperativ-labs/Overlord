import type { WorkspaceMemberDto } from '@overlord/contract';

/** Display name, else handle, else email, else `fallback`. */
export function displayNameOf<F extends string | null>(
  person: { displayName?: string | null; handle?: string | null; email?: string | null },
  fallback: F
): string | F {
  return person.displayName?.trim() || person.handle || person.email || fallback;
}

/**
 * Returns the consistent display label for a workspace member across webapp
 * surfaces. Handles are useful identity when a display name has not been set.
 */
export function memberLabel(member: WorkspaceMemberDto): string {
  return displayNameOf(member, 'Member');
}

export function memberInitials(member: WorkspaceMemberDto): string {
  return memberLabel(member).slice(0, 2).toUpperCase();
}
