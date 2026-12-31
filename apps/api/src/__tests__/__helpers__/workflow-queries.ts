import type * as Database from "@wraps/db";

type MockedModule = Pick<
  typeof Database,
  | "claimExecutionForStep"
  | "claimStepExecution"
  | "claimWaitingExecution"
  | "completeWaitStep"
  | "countExecutionsByStatus"
  | "countUnfinishedExecutions"
  | "findContactById"
  | "findExecutionAllTenants"
  | "findLatestCompletedStep"
  | "findLatestUnfinishedExecution"
  | "findSegment"
  | "findTopic"
  | "findWorkflow"
  | "findWorkflowWithTenant"
  | "hasCompletedExecutionSince"
  | "hasContactExecutionSince"
  | "insertContactTopics"
  | "listActiveContactIds"
  | "recordEmailSentToContacts"
  | "recordSmsSentToContacts"
  | "updateContactFields"
  | "updateContactTopics"
  | "updateExecutionFields"
  | "updateStepExecution"
  | "updateWorkflowFields"
> & { db: unknown };

/**
 * For a `vi.mock("@wraps/db")` that spreads the real module and replaces `db`:
 * runs the workflow workers' repository functions against that `db`. The real
 * functions build the queries, so a test sees each table read, `SET` and
 * `WHERE` exactly as it reaches the database. `insertWorkflowExecution` and
 * `finishExecution` are not here: the workers always give them a transaction.
 */
export function withWorkflowQueries<T extends Record<string, unknown>>(
  mocked: T
): T {
  const real = mocked as unknown as MockedModule;
  const client = real.db as typeof Database.db;
  return {
    ...mocked,
    claimExecutionForStep: (id, organizationId, stepId, dbClient = client) =>
      real.claimExecutionForStep(id, organizationId, stepId, dbClient),
    claimStepExecution: (step, timeoutMinutes, dbClient = client) =>
      real.claimStepExecution(step, timeoutMinutes, dbClient),
    claimWaitingExecution: (id, organizationId, dbClient = client) =>
      real.claimWaitingExecution(id, organizationId, dbClient),
    completeWaitStep: (executionId, stepId, branch, dbClient = client) =>
      real.completeWaitStep(executionId, stepId, branch, dbClient),
    countExecutionsByStatus: (workflowId, organizationId, dbClient = client) =>
      real.countExecutionsByStatus(workflowId, organizationId, dbClient),
    countUnfinishedExecutions: (
      workflowId,
      organizationId,
      dbClient = client
    ) => real.countUnfinishedExecutions(workflowId, organizationId, dbClient),
    findContactById: (id, scope, dbClient = client) =>
      real.findContactById(id, scope, dbClient),
    findExecutionAllTenants: (id, organizationId, dbClient = client) =>
      real.findExecutionAllTenants(id, organizationId, dbClient),
    findLatestCompletedStep: (
      executionId,
      stepType,
      stepIdPattern,
      dbClient = client
    ) =>
      real.findLatestCompletedStep(
        executionId,
        stepType,
        stepIdPattern,
        dbClient
      ),
    findLatestUnfinishedExecution: (
      execution,
      organizationId,
      dbClient = client
    ) =>
      real.findLatestUnfinishedExecution(execution, organizationId, dbClient),
    findSegment: (id, scope, dbClient = client) =>
      real.findSegment(id, scope, dbClient),
    findTopic: (id, scope, dbClient = client) =>
      real.findTopic(id, scope, dbClient),
    findWorkflow: (id, scope, dbClient = client) =>
      real.findWorkflow(id, scope, dbClient),
    findWorkflowWithTenant: (id, organizationId, dbClient = client) =>
      real.findWorkflowWithTenant(id, organizationId, dbClient),
    hasCompletedExecutionSince: (
      execution,
      organizationId,
      since,
      dbClient = client
    ) =>
      real.hasCompletedExecutionSince(
        execution,
        organizationId,
        since,
        dbClient
      ),
    hasContactExecutionSince: (
      contactId,
      organizationId,
      since,
      dbClient = client
    ) =>
      real.hasContactExecutionSince(contactId, organizationId, since, dbClient),
    insertContactTopics: (scope, rows, onConflict, dbClient = client) =>
      real.insertContactTopics(scope, rows, onConflict, dbClient),
    listActiveContactIds: (scope, limit, dbClient = client) =>
      real.listActiveContactIds(scope, limit, dbClient),
    recordEmailSentToContacts: (contactIds, scope, dbClient = client) =>
      real.recordEmailSentToContacts(contactIds, scope, dbClient),
    recordSmsSentToContacts: (contactIds, scope, dbClient = client) =>
      real.recordSmsSentToContacts(contactIds, scope, dbClient),
    updateContactFields: (id, scope, fields, dbClient = client) =>
      real.updateContactFields(id, scope, fields, dbClient),
    updateContactTopics: (scope, target, values, dbClient = client) =>
      real.updateContactTopics(scope, target, values, dbClient),
    updateExecutionFields: (id, organizationId, fields, dbClient = client) =>
      real.updateExecutionFields(id, organizationId, fields, dbClient),
    updateStepExecution: (id, fields, dbClient = client) =>
      real.updateStepExecution(id, fields, dbClient),
    updateWorkflowFields: (id, scope, fields, dbClient = client) =>
      real.updateWorkflowFields(id, scope, fields, dbClient),
  } satisfies Omit<MockedModule, "db"> & T;
}
