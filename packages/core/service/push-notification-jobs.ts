import type { PushNotificationCategory } from '@overlord/contract';

import {
  NOTIFICATION_MODES,
  type NotificationMode,
  notificationTypesForTransport
} from './notifications/catalog.js';

// REST DTOs generated from contract/api/openapi.yaml (ADR 0006).
export type { PushNotificationCategory } from '@overlord/contract';

/** Lifecycle-only categories eligible for the existing standard APNs transport. */
export const PUSH_NOTIFICATION_CATEGORIES = notificationTypesForTransport('apns');

/** Reserved master-switch category stored alongside the real ones. */
export const PUSH_NOTIFICATION_MASTER_CATEGORY = 'all';

export const PUSH_NOTIFICATION_MODES = NOTIFICATION_MODES;

export type PushNotificationMode = NotificationMode;

export function isPushNotificationCategory(value: unknown): value is PushNotificationCategory {
  return (
    typeof value === 'string' && (PUSH_NOTIFICATION_CATEGORIES as readonly string[]).includes(value)
  );
}

export function isPushNotificationMode(value: unknown): value is PushNotificationMode {
  return (
    typeof value === 'string' && (PUSH_NOTIFICATION_MODES as readonly string[]).includes(value)
  );
}
