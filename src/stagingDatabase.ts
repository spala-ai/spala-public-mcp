import { SpalaApiError, STAGING_DATABASE_RESULT_UNKNOWN, type SpalaApiClient } from './spalaApi.js';

export type StagingDatabaseOutcome = 'preview' | 'switched' | 'not_switched' | 'unknown';

export type StagingDatabaseResult = {
  outcome: StagingDatabaseOutcome;
  body: Record<string, unknown>;
  isError: boolean;
  /** Set when a call failed, for the telemetry code only. */
  error?: unknown;
};

type StagingDatabaseInput = { projectId: string; confirm: boolean };
type ToolCall = { tool: string; arguments: Record<string, unknown> };

const REPEAT_IS_SAFE = 'Repeating the same call with confirm true is safe: a staging database that already exists is reused.';

/** Keep the kind of failure, drop every word the upstream wrote. */
function withoutUpstreamText(error: SpalaApiError): SpalaApiError {
  return new SpalaApiError({ category: error.category, status: error.status, message: 'The Spala project could not be read.' });
}

function isUnknown(error: unknown): boolean {
  return error instanceof SpalaApiError && error.code === STAGING_DATABASE_RESULT_UNKNOWN;
}

/** Plain reason for a definite refusal. Built from the status alone, so no upstream text can reach the user. */
function reason(error: unknown): string {
  const status = error instanceof SpalaApiError ? error.status : undefined;
  if (status === 401) return 'The Spala sign-in has expired, so the user needs to sign in again.';
  if (status === 402) return 'The current Spala plan does not cover this.';
  if (status === 403) return 'The signed-in account is not allowed to change this project\'s database.';
  if (status === 404) return 'The project was not found for the signed-in account.';
  if (status === 409) return 'Another change to this project may be running, or the project is not ready for this change.';
  if (status === 423) return 'The project is locked at the moment.';
  return 'Spala could not do this right now.';
}

async function preview(api: SpalaApiClient, projectId: string, confirmCall: ToolCall): Promise<StagingDatabaseResult> {
  const [handoff, environments] = await Promise.allSettled([
    api.getProjectHandoff(projectId),
    api.getProjectEnvironments(projectId),
  ]);
  if (handoff.status === 'rejected' && handoff.reason instanceof SpalaApiError
    && [401, 403, 404].includes(handoff.reason.status ?? 0)) {
    throw withoutUpstreamText(handoff.reason);
  }
  const projectName = handoff.status === 'fulfilled' ? handoff.value.projectName : undefined;
  const hasStaging = environments.status === 'fulfilled' && environments.value.hasStaging;
  return {
    outcome: 'preview',
    isError: false,
    body: {
      ok: true,
      preview: true,
      projectId,
      ...(projectName ? { projectName } : {}),
      message: 'Nothing has changed yet. This is what will happen after the user says yes.',
      whatWillHappen: [
        hasStaging
          ? 'This project already has a staging database. It is used as it is, with any records already in it.'
          : 'Spala creates a new empty database with the same tables. No records are copied.',
        'The app in Spala switches to the staging database.',
        'The old database stays as it is. It is not deleted.',
        'Later publishes change only the staging database.',
        'Environment variables, such as mail or payment keys, stay the same as now. The user should replace live keys with test keys in Spala.',
      ],
      warning: hasStaging
        ? 'If people still use the app at its Spala address, they will see the staging database instead of their current data after the switch.'
        : 'If people still use the app at its Spala address, they will see an empty database after the switch.',
      nextSteps: [
        'Show the user what will happen and the warning, and ask for a clear yes.',
        'Only after the user says yes, make the call in confirmCall. It can take several minutes.',
      ],
      confirmCall,
    },
  };
}

export async function runStagingDatabase(
  api: SpalaApiClient,
  { projectId, confirm }: StagingDatabaseInput,
  confirmCall: ToolCall,
): Promise<StagingDatabaseResult> {
  if (!confirm) return await preview(api, projectId, confirmCall);

  // The name is a courtesy in the answer; it must neither delay nor block the change.
  const projectNamePromise = api.getProjectHandoff(projectId).then(handoff => handoff.projectName, () => undefined);
  const identity = async () => {
    const projectName = await projectNamePromise;
    return { projectId, ...(projectName ? { projectName } : {}) };
  };

  let created: Awaited<ReturnType<SpalaApiClient['createStagingDatabase']>>;
  try {
    created = await api.createStagingDatabase(projectId);
  } catch (error) {
    if (isUnknown(error)) {
      return {
        outcome: 'unknown',
        isError: true,
        error,
        body: {
          error: STAGING_DATABASE_RESULT_UNKNOWN,
          ...await identity(),
          message: 'Spala did not answer in time, so it is not known whether the staging database was created. This call did not ask Spala to switch the app.',
          nextSteps: ['Wait a minute, then make the call in confirmCall again.', REPEAT_IS_SAFE],
          confirmCall,
        },
      };
    }
    const status = error instanceof SpalaApiError ? error.status : undefined;
    // Sign-in, access and plan problems have shared answers with the right next action.
    if (status !== undefined && [401, 402, 403, 404].includes(status)) throw error;
    return {
      outcome: 'not_switched',
      isError: true,
      error,
      body: {
        ok: false,
        error: 'staging_database_not_created',
        ...await identity(),
        message: `No staging database was created by this call, and the app was not switched. ${reason(error)}`,
        nextSteps: ['Wait a minute, then make the call in confirmCall again.', REPEAT_IS_SAFE],
        confirmCall,
      },
    };
  }

  try {
    const used = await api.useStagingDatabase(projectId);
    const database = used.database ?? created.database;
    // A repeated call can name the staging database as both; that is no previous database.
    const previousDatabase = used.previousDatabase === database ? undefined : used.previousDatabase;
    return {
      outcome: 'switched',
      isError: false,
      body: {
        ok: true,
        ...await identity(),
        ...(database ? { database } : {}),
        ...(previousDatabase ? { previousDatabase } : {}),
        message: 'The app in Spala now uses the staging database. The old database was kept and not changed.',
        nextSteps: [
          'Tell the user to replace live mail, payment and other keys with test keys in the project\'s environment variables in Spala.',
          created.existed
            ? 'The staging database already existed, so it may hold earlier test records.'
            : 'The new database is empty, so app users and test records need to be added again.',
          'Later publishes change only the staging database.',
        ],
      },
    };
  } catch (error) {
    const unknown = isUnknown(error);
    // An existing staging database may already be in use from an earlier call, so only a fresh one proves "still on the old one".
    const notSwitched = created.existed
      ? 'The staging database exists, but this call did not switch the app to it.'
      : 'The staging database exists, but the app is still on its old database.';
    return {
      outcome: unknown ? 'unknown' : 'not_switched',
      isError: true,
      error,
      body: {
        ...(unknown ? {} : { ok: false }),
        error: unknown ? STAGING_DATABASE_RESULT_UNKNOWN : 'staging_database_not_switched',
        ...await identity(),
        ...(created.database ? { stagingDatabase: created.database } : {}),
        message: unknown
          ? 'The staging database exists. Spala did not answer in time, so it is not known whether the app has switched to it.'
          : `${notSwitched} ${reason(error)}`,
        nextSteps: [
          unknown
            ? 'Wait a minute, then make the call in confirmCall again.'
            : 'Make the call in confirmCall again to finish the switch.',
          REPEAT_IS_SAFE,
        ],
        confirmCall,
      },
    };
  }
}
