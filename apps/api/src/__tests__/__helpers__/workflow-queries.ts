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
    claimExecutionForStep: (id, organizationId, stepId) =>
      real.claimExecutionForStep(id, organizationId, stepId, client),
    claimStepExecution: (step, timeoutMinutes) =>
      real.claimStepExecution(step, timeoutMinutes, client),
    claimWaitingExecution: (id, organizationId) =>
      real.claimWaitingExecution(id, organizationId, client),
    completeWaitStep: (executionId, stepId, branch) =>
      real.completeWaitStep(executionId, stepId, branch, client),
    countExecutionsByStatus: (workflowId, organizationId) =>
      real.countExecutionsByStatus(workflowId, organizationId, client),
    countUnfinishedExecutions: (workflowId, organizationId) =>
      real.countUnfinishedExecutions(workflowId, organizationId, client),
    findContactById: (id, scope) => real.findContactById(id, scope, client),
    findExecutionAllTenants: (id, organizationId) =>
      real.findExecutionAllTenants(id, organizationId, client),
    findLatestCompletedStep: (executionId, stepType, stepIdPattern) =>
      real.findLatestCompletedStep(
        executionId,
        stepType,
        stepIdPattern,
        client
      ),
    findLatestUnfinishedExecution: (execution, organizationId) =>
      real.findLatestUnfinishedExecution(execution, organizationId, client),
    findSegment: (id, scope) => real.findSegment(id, scope, client),
    findTopic: (id, scope) => real.findTopic(id, scope, client),
    findWorkflow: (id, scope) => real.findWorkflow(id, scope, client),
    findWorkflowWithTenant: (id, organizationId) =>
      real.findWorkflowWithTenant(id, organizationId, client),
    hasCompletedExecutionSince: (execution, organizationId, since) =>
      real.hasCompletedExecutionSince(execution, organizationId, since, client),
    hasContactExecutionSince: (contactId, organizationId, since) =>
      real.hasContactExecutionSince(contactId, organizationId, since, client),
    insertContactTopics: (scope, rows, onConflict, dbClient = client) =>
      real.insertContactTopics(scope, rows, onConflict, dbClient),
    listActiveContactIds: (scope, limit) =>
      real.listActiveContactIds(scope, limit, client),
    recordEmailSentToContacts: (contactIds, scope) =>
      real.recordEmailSentToContacts(contactIds, scope, client),
    recordSmsSentToContacts: (contactIds, scope) =>
      real.recordSmsSentToContacts(contactIds, scope, client),
    updateContactFields: (id, scope, fields) =>
      real.updateContactFields(id, scope, fields, client),
    updateContactTopics: (scope, target, values, dbClient = client) =>
      real.updateContactTopics(scope, target, values, dbClient),
    updateExecutionFields: (id, organizationId, fields) =>
      real.updateExecutionFields(id, organizationId, fields, client),
    updateStepExecution: (id, fields) =>
      real.updateStepExecution(id, fields, client),
    updateWorkflowFields: (id, scope, fields, dbClient = client) =>
      real.updateWorkflowFields(id, scope, fields, dbClient),
  } satisfies Omit<MockedModule, "db"> & T;
}
