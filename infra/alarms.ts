/**
 * Platform Alerting Infrastructure
 *
 * SNS topic + CloudWatch alarms for DLQ monitoring.
 * Alerts when any message lands in the workflow, batch, or marketplace DLQs.
 */

import { apiHandler } from "./api";
import { marketplaceDlq } from "./marketplace";
import {
  batchDlq,
  batchQueue,
  batchSenderSubscription,
  workflowDlq,
  workflowQueue,
} from "./queues";
import {
  realtimeConnectRoute,
  realtimeDefaultRoute,
  realtimeDisconnectRoute,
} from "./realtime";
import { templateRenderer } from "./renderer";

// SNS topic for alarm notifications
export const alertsTopic = new aws.sns.Topic("AlertsTopic", {
  name: $interpolate`wraps-alerts-${$app.stage}`,
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Optional email subscription (only created if ALERT_EMAIL is set)
if (process.env.ALERT_EMAIL) {
  new aws.sns.TopicSubscription("AlertsEmailSubscription", {
    topic: alertsTopic.arn,
    protocol: "email",
    endpoint: process.env.ALERT_EMAIL,
  });
}

// Alarm: DLQ arrivals. This DLQ has a Lambda consumer that drains it in
// seconds, so the visible-count rarely reads >= 1. Every arrival is
// received by the consumer at least once (more if it times out or
// crashes and the batch is redelivered), so Sum(NumberOfMessagesReceived)
// >= 1 catches them (NumberOfMessagesSent skips redrive-policy moves).
new aws.cloudwatch.MetricAlarm("WorkflowDlqAlarm", {
  name: $interpolate`wraps-workflow-dlq-${$app.stage}`,
  alarmDescription: "One or more workflow jobs landed in the dead-letter queue",
  namespace: "AWS/SQS",
  metricName: "NumberOfMessagesReceived",
  dimensions: {
    QueueName: workflowDlq.nodes.queue.name,
  },
  statistic: "Sum",
  period: 300,
  evaluationPeriods: 1,
  threshold: 1,
  comparisonOperator: "GreaterThanOrEqualToThreshold",
  treatMissingData: "notBreaching",
  alarmActions: [alertsTopic.arn],
  okActions: [alertsTopic.arn],
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Alarm: DLQ arrivals. This DLQ has a Lambda consumer that drains it in
// seconds, so the visible-count rarely reads >= 1. Every arrival is
// received by the consumer at least once (more if it times out or
// crashes and the batch is redelivered), so Sum(NumberOfMessagesReceived)
// >= 1 catches them (NumberOfMessagesSent skips redrive-policy moves).
new aws.cloudwatch.MetricAlarm("BatchDlqAlarm", {
  name: $interpolate`wraps-batch-dlq-${$app.stage}`,
  alarmDescription: "One or more batch jobs landed in the dead-letter queue",
  namespace: "AWS/SQS",
  metricName: "NumberOfMessagesReceived",
  dimensions: {
    QueueName: batchDlq.nodes.queue.name,
  },
  statistic: "Sum",
  period: 300,
  evaluationPeriods: 1,
  threshold: 1,
  comparisonOperator: "GreaterThanOrEqualToThreshold",
  treatMissingData: "notBreaching",
  alarmActions: [alertsTopic.arn],
  okActions: [alertsTopic.arn],
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Alarm: DLQ arrivals. This DLQ has a Lambda consumer that drains it in
// seconds, so the visible-count rarely reads >= 1. Every arrival is
// received by the consumer at least once (more if it times out or
// crashes and the batch is redelivered), so Sum(NumberOfMessagesReceived)
// >= 1 catches them (NumberOfMessagesSent skips redrive-policy moves).
new aws.cloudwatch.MetricAlarm("MarketplaceDlqAlarm", {
  name: $interpolate`wraps-marketplace-dlq-${$app.stage}`,
  alarmDescription:
    "One or more marketplace events landed in the dead-letter queue",
  namespace: "AWS/SQS",
  metricName: "NumberOfMessagesReceived",
  dimensions: {
    QueueName: marketplaceDlq.nodes.queue.name,
  },
  statistic: "Sum",
  period: 300,
  evaluationPeriods: 1,
  threshold: 1,
  comparisonOperator: "GreaterThanOrEqualToThreshold",
  treatMissingData: "notBreaching",
  alarmActions: [alertsTopic.arn],
  okActions: [alertsTopic.arn],
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Alarm: batch messages sitting too long on the main queue.
// DLQ alarm only fires AFTER 3 retries — roughly 15+ min of failure before
// a broadcast operator sees anything. This fires earlier: if the oldest
// message on the main queue has been waiting >= 15 min, something is
// blocking the worker and we want to know BEFORE DLQ landing.
new aws.cloudwatch.MetricAlarm("BatchQueueAgeAlarm", {
  name: $interpolate`wraps-batch-queue-age-${$app.stage}`,
  alarmDescription:
    "Oldest batch message has been on the queue for >= 15 minutes — worker likely stalled",
  namespace: "AWS/SQS",
  metricName: "ApproximateAgeOfOldestMessage",
  dimensions: {
    QueueName: batchQueue.nodes.queue.name,
  },
  statistic: "Maximum",
  period: 60,
  evaluationPeriods: 3,
  threshold: 900, // 15 minutes
  comparisonOperator: "GreaterThanOrEqualToThreshold",
  treatMissingData: "notBreaching",
  alarmActions: [alertsTopic.arn],
  okActions: [alertsTopic.arn],
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Alarm: workflow messages sitting too long on the main queue. Only the batch
// queue had an age alarm — a stalled workflow processor (the SQS-triggered
// consumer of workflowQueue) went undetected until executions backed up badly
// enough to surface elsewhere.
new aws.cloudwatch.MetricAlarm("WorkflowQueueAgeAlarm", {
  name: $interpolate`wraps-workflow-queue-age-${$app.stage}`,
  alarmDescription:
    "Oldest workflow message ≥ 15 minutes — processor likely stalled",
  namespace: "AWS/SQS",
  metricName: "ApproximateAgeOfOldestMessage",
  dimensions: {
    QueueName: workflowQueue.nodes.queue.name,
  },
  statistic: "Maximum",
  period: 60,
  evaluationPeriods: 3,
  threshold: 900, // 15 minutes
  comparisonOperator: "GreaterThanOrEqualToThreshold",
  treatMissingData: "notBreaching",
  alarmActions: [alertsTopic.arn],
  okActions: [alertsTopic.arn],
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Alarm: Lambda's recursive-loop detection stopped the batch sender's
// self-invocation chain and dropped an invocation. infra/queues.ts's
// FunctionRecursionConfig explains why this matters: before it existed, AWS
// silently cut every broadcast at 800 recipients this way, and destroying the
// recursion config would bring that back. This metric is the only evidence a
// drop ever produces.
new aws.cloudwatch.MetricAlarm("BatchSenderRecursionDroppedAlarm", {
  name: $interpolate`wraps-batch-recursion-dropped-${$app.stage}`,
  alarmDescription:
    "The batch sender's recursive self-invocation was dropped — a broadcast may have been cut short",
  namespace: "AWS/Lambda",
  metricName: "RecursiveInvocationsDropped",
  dimensions: {
    FunctionName: batchSenderSubscription.nodes.function.name,
  },
  statistic: "Sum",
  period: 300,
  evaluationPeriods: 1,
  threshold: 1,
  comparisonOperator: "GreaterThanOrEqualToThreshold",
  treatMissingData: "notBreaching",
  alarmActions: [alertsTopic.arn],
  okActions: [alertsTopic.arn],
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Alarm: the template renderer throttled. Its reserved concurrency (50) also
// caps tenant environments at about 125, since each org gets its own
// (infra/renderer.ts). A throttle means compiles failed with 503. Raise
// `reserved`; each +1 buys 2.5 environments.
new aws.cloudwatch.MetricAlarm("TemplateRendererThrottlesAlarm", {
  name: $interpolate`wraps-template-renderer-throttles-${$app.stage}`,
  alarmDescription:
    "The template renderer throttled: template compiles failed. Raise its reserved concurrency (infra/renderer.ts)",
  namespace: "AWS/Lambda",
  metricName: "Throttles",
  dimensions: {
    FunctionName: templateRenderer.name,
  },
  statistic: "Sum",
  period: 300,
  evaluationPeriods: 1,
  threshold: 0,
  comparisonOperator: "GreaterThanThreshold",
  treatMissingData: "notBreaching",
  alarmActions: [alertsTopic.arn],
  okActions: [alertsTopic.arn],
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Alarm: the API saw the renderer throttle. The renderer's own Throttles
// metric (above) may not count the throttle this design is likeliest to hit:
// the tenant-environment cap (2,500 per 1,000 concurrency, idle ones
// included), which Lambda reports to the caller as TooManyRequestsException.
// So the signal also comes from the API's own warn line
// (apps/api/src/lib/template-compiler.ts, kind "throttled").
new aws.cloudwatch.LogMetricFilter("TemplateRendererThrottledFilter", {
  name: $interpolate`wraps-template-renderer-throttled-${$app.stage}`,
  logGroupName: apiHandler.nodes.logGroup.apply((logGroup) => logGroup!.name),
  pattern: '{ $.kind = "throttled" && $.msg = "template renderer throttled" }',
  metricTransformation: {
    name: "TemplateRendererThrottled",
    namespace: "Wraps/Api",
    value: "1",
    unit: "Count",
  },
});

new aws.cloudwatch.MetricAlarm("TemplateRendererThrottledAlarm", {
  name: $interpolate`wraps-template-renderer-throttled-${$app.stage}`,
  alarmDescription:
    "The API's template renderer invokes were throttled (possibly the tenant-environment cap): template compiles failed. Raise the renderer's reserved concurrency (infra/renderer.ts)",
  namespace: "Wraps/Api",
  metricName: "TemplateRendererThrottled",
  statistic: "Sum",
  period: 300,
  evaluationPeriods: 1,
  threshold: 0,
  comparisonOperator: "GreaterThanThreshold",
  treatMissingData: "notBreaching",
  alarmActions: [alertsTopic.arn],
  okActions: [alertsTopic.arn],
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Alarm: POST /v1/events/ requests taking >= 3 s.
//
// The single-event ingest route is the slowest route on the API — p50 near 1 s
// with a recurring 6-7 s tail — and had no monitoring of any kind, so it drove
// the API Gateway latency p99 while staying invisible. An API-wide p99 alarm
// cannot see it once the SES webhook volume dominates request counts, so the
// signal comes from the route's own structured log line (`path` + `durationMs`)
// instead of the gateway metric.
new aws.cloudwatch.LogMetricFilter("EventsRouteSlowRequestsFilter", {
  name: $interpolate`wraps-events-route-slow-${$app.stage}`,
  logGroupName: apiHandler.nodes.logGroup.apply((logGroup) => logGroup!.name),
  // `path` is the requested pathname, not the matched route, and the route
  // answers both spellings — so keying on the trailing-slash form alone would
  // let a client hitting /v1/events produce no metric at all, leaving the alarm
  // silently dead rather than quiet.
  //
  // 10 s, not 3 s: the route's existing tail is a recurring 6-7 s on roughly one
  // request in ten. An alarm at 3 s would therefore be in ALARM from the moment
  // it deploys and would stay there, which teaches everyone to ignore it. 10 s
  // is unambiguously worse than the known baseline, so firing means something
  // changed. Lower it once the tail itself is fixed.
  pattern:
    '{ ($.path = "/v1/events/" || $.path = "/v1/events") && $.durationMs >= 10000 }',
  metricTransformation: {
    name: "EventsRouteSlowRequests",
    namespace: "Wraps/Api",
    value: "1",
    unit: "Count",
  },
});

new aws.cloudwatch.MetricAlarm("EventsRouteLatencyAlarm", {
  name: $interpolate`wraps-events-route-latency-${$app.stage}`,
  alarmDescription:
    "One or more POST /v1/events requests took >= 10 s in the last 5 minutes",
  namespace: "Wraps/Api",
  metricName: "EventsRouteSlowRequests",
  statistic: "Sum",
  period: 300,
  evaluationPeriods: 1,
  threshold: 1,
  comparisonOperator: "GreaterThanOrEqualToThreshold",
  treatMissingData: "notBreaching",
  alarmActions: [alertsTopic.arn],
  okActions: [alertsTopic.arn],
  tags: {
    ManagedBy: "sst",
    Service: "wraps-api",
  },
});

// Alarms: a realtime WebSocket handler threw. $connect throws only on a
// DynamoDB error (refusals are returned), which rejects the connect; clients
// fall back to polling, so the editor keeps working while this fires.
for (const [route, kind, Name] of [
  [realtimeConnectRoute, "connect", "Connect"],
  [realtimeDisconnectRoute, "disconnect", "Disconnect"],
  [realtimeDefaultRoute, "default", "Default"],
] as const) {
  new aws.cloudwatch.MetricAlarm(`Realtime${Name}ErrorsAlarm`, {
    name: $interpolate`wraps-realtime-${kind}-errors-${$app.stage}`,
    alarmDescription: `The realtime WebSocket $${kind} handler threw (infra/realtime.ts)`,
    namespace: "AWS/Lambda",
    metricName: "Errors",
    dimensions: {
      FunctionName: route.nodes.function.name,
    },
    statistic: "Sum",
    period: 300,
    evaluationPeriods: 1,
    threshold: 0,
    comparisonOperator: "GreaterThanThreshold",
    treatMissingData: "notBreaching",
    alarmActions: [alertsTopic.arn],
    okActions: [alertsTopic.arn],
    tags: {
      ManagedBy: "sst",
      Service: "wraps-api",
    },
  });
}
